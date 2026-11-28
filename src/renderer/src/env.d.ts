/// <reference types="vite/client" />

import type { MeridianApi } from "@shared/ipc";

declare global {
  interface Window {
    /** Secure bridge exposed by the preload script. */
    meridian: MeridianApi;
  }
}

export {};
