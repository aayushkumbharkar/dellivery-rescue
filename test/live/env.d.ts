declare global {
  namespace Cloudflare {
    interface Env {
      LIVE_TMS_API_KEY: string;
      LIVE_TMS_BASE_URL: string;
      LIVE_TMS_TENANT_ID: string;
    }
  }
}
export {};
