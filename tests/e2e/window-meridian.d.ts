import type { MeridianApi } from "../../src/shared/ipc";

declare global {
  interface Window {
    meridian: MeridianApi;
  }
}

export {};
