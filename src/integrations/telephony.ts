import type { SmartFlowAgent, SmartFlowCall } from "./smartflow/types.js";

export type TelephonyProvider = "smartflo" | "myoperator";

export const MYOPERATOR_FILE_PREFIX = "myoperator-file:";

export interface TelephonyClient {
  readonly provider: TelephonyProvider;
  getAllCalls(params: {
    from: Date;
    to: Date;
    timezone?: string;
    maxPages?: number;
  }): Promise<SmartFlowCall[]>;
  getAgents(): Promise<SmartFlowAgent[]>;
  resolveRecordingUrl?(recordingRef: string): Promise<string>;
}

