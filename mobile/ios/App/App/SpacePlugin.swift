import Capacitor
import Security
import WebKit

class LauncherController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(SpacePlugin())
    }
}

// Never forward a credential or OAuth form to a redirect target.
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
    let pluginMethods: [CAPPluginMethod] = ["open", "close", "probe", "vault", "browser", "oauth"].map {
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
         kSecAttrService as String: "co.huggingface.agentmanager.hub",
         kSecAttrAccount as String: site]
    }

    private func store(_ call: CAPPluginCall, _ site: String, _ value: String) {
        let key = query(site)
        var status: OSStatus
        if value.isEmpty {
            status = SecItemDelete(key as CFDictionary)
            if status == errSecItemNotFound { status = errSecSuccess }
        } else {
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

    @objc func vault(_ call: CAPPluginCall) {
        if let value = call.getString("value") { store(call, "session", value); return }
        var key = query("session")
        key[kSecReturnData as String] = true
        var value: CFTypeRef?
        let status = SecItemCopyMatching(key as CFDictionary, &value)
        if status == errSecItemNotFound { call.resolve(["value": ""]); return }
        guard status == errSecSuccess, let data = value as? Data,
              let text = String(data: data, encoding: .utf8) else { call.reject("Keychain unavailable"); return }
        call.resolve(["value": text])
    }

    @objc func browser(_ call: CAPPluginCall) {
        guard let url = URL(string: call.getString("url") ?? ""), url.scheme == "https",
              url.user == nil, url.password == nil, url.port == nil,
              url.host == "huggingface.co" || url.host == "hf.co" else { call.reject("Invalid URL"); return }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [.universalLinksOnly: false]) { ok in
                if ok { call.resolve() } else { call.reject("Browser unavailable") }
            }
        }
    }

    @objc func oauth(_ call: CAPPluginCall) {
        guard let endpoint = call.getString("endpoint"), ["device", "token"].contains(endpoint),
              let url = URL(string: "https://huggingface.co/oauth/" + endpoint),
              let form = call.getString("form") else { call.reject("Invalid request"); return }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpShouldHandleCookies = false
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data(form.utf8)
        let session = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)
        session.dataTask(with: request) { data, response, _ in
            defer { session.finishTasksAndInvalidate() }
            guard let http = response as? HTTPURLResponse, [200, 400].contains(http.statusCode),
                  let data = data, let body = String(data: data, encoding: .utf8) else {
                call.reject("OAuth unavailable")
                return
            }
            call.resolve(["body": body])
        }.resume()
    }

    private func cookie(_ call: CAPPluginCall) -> String? {
        guard let jwt = call.getString("jwt"),
              jwt.range(of: #"\A[A-Za-z0-9._-]+\z"#, options: .regularExpression) != nil else {
            call.reject("Invalid session")
            return nil
        }
        return "spaces-jwt=" + jwt
    }

    @objc func probe(_ call: CAPPluginCall) {
        guard let site = origin(call), let url = URL(string: site + "/api/health"),
              let cookie = cookie(call) else { return }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        request.httpShouldHandleCookies = false
        request.setValue(cookie, forHTTPHeaderField: "Cookie")
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.timeoutIntervalForResource = 15
        let session = URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
        session.dataTask(with: request) { _, response, _ in
            call.resolve(["status": (response as? HTTPURLResponse)?.statusCode ?? 0])
            session.finishTasksAndInvalidate()
        }.resume()
    }

    private func allowed(_ url: URL) -> Bool {
        url.scheme == "https" && url.port == nil && url.user == nil && url.password == nil &&
            (url.host == "huggingface.co" || url.host == host)
    }

    @objc func open(_ call: CAPPluginCall) {
        guard let site = origin(call), let url = URL(string: site), let value = cookie(call) else { return }
        DispatchQueue.main.async {
            let fields = ["Set-Cookie": value + "; Path=/; Secure; HttpOnly; SameSite=None"]
            guard let parent = self.bridge?.viewController?.view, self.page == nil,
                  let cookie = HTTPCookie.cookies(withResponseHeaderFields: fields, for: url).first,
                  cookie.isHTTPOnly, cookie.isSecure, cookie.domain == url.host else {
                call.reject("Cannot open session")
                return
            }
            self.host = url.host
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            // Never attach Capacitor script message handlers to remote content.
            let page = WKWebView(frame: .zero, configuration: config)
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
            config.websiteDataStore.httpCookieStore.setCookie(cookie) {
                guard self.page === page else { call.reject("Closed"); return }
                page.load(URLRequest(url: url, timeoutInterval: 30))
                call.resolve()
            }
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
        if response.isForMainFrame, let http = response.response as? HTTPURLResponse, http.statusCode >= 400 {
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
