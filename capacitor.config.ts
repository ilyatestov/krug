import type { CapacitorConfig } from '@capacitor/cli';
const url = process.env.KRUG_SERVER_URL || 'https://krug-studio.ai.studio';
const config: CapacitorConfig = {
  appId: 'ru.ilyatestov.krug',
  appName: 'Круг',
  webDir: 'frontend',
  server: { url, allowNavigation: [new URL(url).hostname] },
};
export default config;
