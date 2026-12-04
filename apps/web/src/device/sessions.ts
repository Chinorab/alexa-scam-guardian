import type { Message } from "@aws-sdk/client-bedrock-runtime";
import type { EngineState } from "@asg/core/dialogue/engine";
import { epochSeconds, type Clock, type HouseholdKind } from "@asg/core/ports/index";
import type { Table } from "@asg/mcp-server/adapters/table";

/** One simulated Echo in one browser. Holds the conversation, never the raw words. */
export interface DeviceSession {
  deviceId: string;
  householdId: string;
  kind: HouseholdKind;
  olderAdultFirstName: string;
  /** Redacted conversation for the full mode, last 20 messages. */
  history: Message[];
  engine: EngineState;
  /** The last line was the model's question: a bare yes or no answers the model. */
  modelAsked?: boolean;
  expiresAt: number;
}

export interface DeviceSessions {
  get(deviceId: string): Promise<DeviceSession | undefined>;
  put(session: DeviceSession): Promise<void>;
}

/**
 * Sessions as the app sees them: a session past its expiresAt counts as missing. Expiry is
 * read on the app's clock, the clock that set it, so a test on a fixed clock keeps passing
 * after that day has gone by.
 */
export function onClock(sessions: DeviceSessions, clock: Clock): DeviceSessions {
  return {
    async get(deviceId) {
      const session = await sessions.get(deviceId);
      return session && session.expiresAt >= epochSeconds(clock.now()) ? session : undefined;
    },
    put: (session) => sessions.put(session),
  };
}

/** In memory sessions for local runs and tests; createWebApp applies the 24 hour lifetime. */
export class MemoryDeviceSessions implements DeviceSessions {
  private sessions = new Map<string, DeviceSession>();

  async get(deviceId: string) {
    const session = this.sessions.get(deviceId);
    return session ? structuredClone(session) : undefined;
  }

  async put(session: DeviceSession) {
    this.sessions.set(session.deviceId, structuredClone(session));
  }
}

/** Sessions on the shared DynamoDB table, so every Lambda instance sees the same Echo. */
export class TableDeviceSessions implements DeviceSessions {
  constructor(private readonly table: Table) {}

  async get(deviceId: string) {
    const row = await this.table.get({ PK: `DEV#${deviceId}`, SK: "SESSION" });
    return row ? (JSON.parse(row.body) as DeviceSession) : undefined;
  }

  async put(session: DeviceSession) {
    await this.table.put({
      PK: `DEV#${session.deviceId}`,
      SK: "SESSION",
      body: JSON.stringify(session),
      expiresAt: session.expiresAt,
    });
  }
}
