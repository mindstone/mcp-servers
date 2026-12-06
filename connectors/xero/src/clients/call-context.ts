import { AsyncLocalStorage } from "node:async_hooks";
import type { XeroClient } from "xero-node";

export interface XeroCallAuth {
  client: XeroClient;
  tenantId: string;
  shortCode?: string;
}

export const xeroCall = new AsyncLocalStorage<{ auth?: XeroCallAuth }>();
