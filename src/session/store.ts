import { generateId } from "../lib/utils";
import type { ChatMessage, Pin, SessionState } from "../types";

export class SessionStore {
  private readonly sessions = new Map<string, SessionState>();

  constructor(private readonly ttlMinutes: number) {}

  getOrCreate(sessionId: string, now = new Date()): SessionState {
    this.clearExpired(now);
    const existing = this.sessions.get(sessionId);
    if (existing) {
      existing.lastActivityAt = now;
      return existing;
    }

    const created: SessionState = {
      sessionId,
      createdAt: now,
      lastActivityAt: now,
      recaps: [],
      compressedFiles: new Map(),
      pins: [],
      tokenHistory: [],
      referencedFiles: new Map(),
      currentTurn: 0,
      lastRequestMessages: null,
      lastPackedMessages: null,
      lastTokensIn: 0,
      lastTokensOut: 0,
      lastWarning: null
    };

    this.sessions.set(sessionId, created);
    return created;
  }

  list(now = new Date()): SessionState[] {
    this.clearExpired(now);
    return [...this.sessions.values()].sort((left, right) =>
      right.lastActivityAt.getTime() - left.lastActivityAt.getTime()
    );
  }

  get(sessionId: string, now = new Date()): SessionState | null {
    this.clearExpired(now);
    const session = this.sessions.get(sessionId) ?? null;
    if (session) {
      session.lastActivityAt = now;
    }
    return session;
  }

  delete(sessionId: string): boolean {
    return this.sessions.delete(sessionId);
  }

  clearExpired(now = new Date()): void {
    const cutoff = now.getTime() - this.ttlMinutes * 60_000;
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.lastActivityAt.getTime() < cutoff) {
        this.sessions.delete(sessionId);
      }
    }
  }

  addPin(sessionId: string, type: Pin["type"], pattern: string): Pin {
    const session = this.getOrCreate(sessionId);
    const existing = session.pins.find((pin) => pin.type === type && pin.pattern === pattern);
    if (existing) {
      return existing;
    }

    const pin: Pin = {
      id: generateId("pin"),
      type,
      pattern,
      createdAt: new Date()
    };

    if (type === "last_n_turns") {
      session.pins = session.pins.filter((item) => item.type !== "last_n_turns");
    }

    session.pins.push(pin);
    return pin;
  }

  removePin(pinId: string): Pin | null {
    for (const session of this.sessions.values()) {
      const index = session.pins.findIndex((pin) => pin.id === pinId);
      if (index >= 0) {
        const [removed] = session.pins.splice(index, 1);
        return removed;
      }
    }

    return null;
  }

  findPin(pinId: string): { sessionId: string; pin: Pin } | null {
    for (const session of this.sessions.values()) {
      const pin = session.pins.find((item) => item.id === pinId);
      if (pin) {
        return { sessionId: session.sessionId, pin };
      }
    }

    return null;
  }

  listPins(sessionId: string): Pin[] {
    return [...(this.sessions.get(sessionId)?.pins ?? [])];
  }

  updateLastMessages(sessionId: string, inputMessages: ChatMessage[], packedMessages: ChatMessage[]): void {
    const session = this.getOrCreate(sessionId);
    session.lastRequestMessages = structuredClone(inputMessages);
    session.lastPackedMessages = structuredClone(packedMessages);
  }
}
