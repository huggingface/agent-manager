import type { CapacitorConfig } from '@capacitor/cli';

// The Capacitor bridge belongs only to the bundled launcher.
export default {
  appId: 'co.huggingface.agentmanager',
  appName: 'Agent Manager',
  webDir: 'dist',
  loggingBehavior: 'none',
  android: { allowMixedContent: false },
  ios: { contentInset: 'never' },
} satisfies CapacitorConfig;
