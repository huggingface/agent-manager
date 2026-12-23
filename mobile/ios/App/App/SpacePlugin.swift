import Capacitor
import Security
import WebKit

class LauncherController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(SpacePlugin())
    }
}

// Health requests have no cookies, cache or redirects. A token never enters
// the launcher, the browsing view or a second request to a redirect target.
private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@objc(SpacePlugin)
class SpacePlugin: CAPPlugin, CAPBridgedPlugin, WKNavigationDelegate, WKUIDelegate {
    let identifier = "SpacePlugin"
    let jsName = "Space"
    let pluginMethods: [CAPPluginMethod] = ["open", "close", "probe", "token"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }
    private var page: WKWebView?
    private var container: UIView?
    private var host: String?

    private func origin(_ call: CAPPluginCall) -> String? {
        guard let value = call.getString("origin"),
              value.range(of: #"\Ahttps://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.hf\.space\z"#,
                          options: .regularExpression) != nil else {
            call.reject("Invalid Space")
            return nil
        }
        return value
    }

    private func query(_ site: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "co.huggingface.agentmanager.wake",
         kSecAttrAccount as String: site]
    }

    private func store(_ call: CAPPluginCall, _ site: String, _ value: String) {
        let key = query(site)
        var status: OSStatus
        if value.isEmpty {
            status = SecItemDelete(key as CFDictionary)
            if status == errSecItemNotFound { status = errSecSuccess }
        } else {
            guard value.range(of: #"\Ahf_[A-Za-z0-9]+\z"#, options: .regularExpression) != nil else {
                call.reject("Invalid token")
                return
            }
            let data: [String: Any] = [
                kSecValueData as String: Data(value.utf8),
                kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            ]
            status = SecItemUpdate(key as CFDictionary, data as CFDictionary)
            if status == errSecItemNotFound {
                status = SecItemAdd(key.merging(data) { _, v in v } as CFDictionary, nil)
            }
        }
        if status == errSecSuccess { call.resolve() } else { call.reject("Keychain unavailable") }
    }

    @objc func token(_ call: CAPPluginCall) {
        guard let site = origin(call) else { return }
        if call.getBool("clear") == true { store(call, site, ""); return }
        DispatchQueue.main.async {
            let prompt = UIAlertController(title: "Wake token", message:
                "Only for \(site)/api/health. Leave blank to remove. Sign in separately in the web view.",
                preferredStyle: .alert)
            prompt.addTextField { field in
                field.isSecureTextEntry = true
                field.placeholder = "hf_…"
                field.autocapitalizationType = .none
            }
            prompt.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in call.resolve() })
            prompt.addAction(UIAlertAction(title: "Save", style: .default) { [weak prompt] _ in
                self.store(call, site, prompt?.textFields?.first?.text?.trimmingCharacters(in: .whitespaces) ?? "")
            })
            self.bridge?.viewController?.present(prompt, animated: true)
        }
    }

    @objc func probe(_ call: CAPPluginCall) {
        guard let site = origin(call), let url = URL(string: site + "/api/health") else { return }
        var key = query(site)
        key[kSecReturnData as String] = true
        var value: CFTypeRef?
        let found = SecItemCopyMatching(key as CFDictionary, &value) == errSecSuccess
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        request.httpShouldHandleCookies = false
        if found, let data = value as? Data, let token = String(data: data, encoding: .utf8) {
            request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        }
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.timeoutIntervalForResource = 15
        let session = URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
        session.dataTask(with: request) { _, response, _ in
            call.resolve(["status": (response as? HTTPURLResponse)?.statusCode ?? 0, "authenticated": found])
            session.finishTasksAndInvalidate()
        }.resume()
    }

    private func allowed(_ url: URL) -> Bool {
        url.scheme == "https" && url.port == nil && url.user == nil && url.password == nil &&
            (url.host == "huggingface.co" || url.host == host)
    }

    @objc func open(_ call: CAPPluginCall) {
        guard let site = origin(call) else { return }
        DispatchQueue.main.async {
            guard let parent = self.bridge?.viewController?.view, self.page == nil,
                  let url = URL(string: call.getString("url") ?? "") else { call.reject("Cannot open"); return }
            self.host = URL(string: site)?.host
            guard self.allowed(url) else { call.reject("Invalid URL"); return }
            // Never attach Capacitor script message handlers to remote content.
            let page = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
            page.navigationDelegate = self
            page.uiDelegate = self
            page.allowsBackForwardNavigationGestures = true
            let close = UIButton(type: .system)
            close.setTitle("Switch Space", for: .normal)
            close.addTarget(self, action: #selector(self.leave), for: .touchUpInside)
            let box = UIView(frame: parent.bounds)
            box.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            box.backgroundColor = .systemBackground
            let stack = UIStackView(arrangedSubviews: [close, page])
            stack.axis = .vertical
            stack.translatesAutoresizingMaskIntoConstraints = false
            box.addSubview(stack)
            parent.addSubview(box)
            let safe = box.safeAreaLayoutGuide
            NSLayoutConstraint.activate([
                close.heightAnchor.constraint(equalToConstant: 44),
                stack.topAnchor.constraint(equalTo: safe.topAnchor),
                stack.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
                stack.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
                stack.trailingAnchor.constraint(equalTo: safe.trailingAnchor)
            ])
            self.container = box
            self.page = page
            page.load(URLRequest(url: url, timeoutInterval: 30))
            call.resolve()
        }
    }

    private func finish(_ failed: Bool) {
        guard let current = page else { return }
        page = nil
        current.stopLoading()
        container?.removeFromSuperview()
        container = nil
        notifyListeners("closed", data: ["failed": failed])
    }

    @objc private func leave() { finish(false) }

    @objc func close(_ call: CAPPluginCall) {
        DispatchQueue.main.async { self.leave(); call.resolve() }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard action.targetFrame?.isMainFrame != false, let url = action.request.url else {
            decisionHandler(.allow)
            return
        }
        if allowed(url) {
            if action.targetFrame == nil {
                decisionHandler(.cancel)
                webView.load(action.request)
            } else { decisionHandler(.allow) }
        } else {
            decisionHandler(.cancel)
            if ["http", "https"].contains(url.scheme ?? "") {
                notifyListeners("external", data: ["url": url.absoluteString])
            }
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if response.isForMainFrame, let http = response.response as? HTTPURLResponse, http.statusCode >= 500 {
            decisionHandler(.cancel)
            if webView === page { finish(true) }
        } else { decisionHandler(.allow) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if webView === page && (error as NSError).code != NSURLErrorCancelled { finish(true) }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if webView === page && (error as NSError).code != NSURLErrorCancelled { finish(true) }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard let presenter = bridge?.viewController, presenter.presentedViewController == nil,
              webView === page else { completionHandler(false); return }
        let prompt = UIAlertController(title: frame.securityOrigin.host, message: message, preferredStyle: .alert)
        prompt.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        prompt.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        presenter.present(prompt, animated: true)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === page { finish(true) }
    }
}
