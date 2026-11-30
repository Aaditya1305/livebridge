// Session admission: per-mode caps, slots held back for paying accounts, and
// one live session per account and per own-keys caller. Pure bookkeeping (integers and a Map) so it is
// free to call once per session; no timers, no I/O, no logging.

export interface AdmissionCaps {
  total: number; // every mode together
  account: number; // account sessions
  keys: number; // own-keys sessions
  paidReserved: number; // slots held back for accounts that have a purchase
}

export type Who =
  | { mode: "token" }
  // `caller` is the address the request came from: own keys prove nothing about who asks, so one caller holds
  // one keys slot at a time. Absent = not tracked.
  | { mode: "keys"; caller?: string }
  | { mode: "account"; accountId: string; hasPurchase: boolean };

// Opaque handle: identity is what matters. Pass it back to release().
export interface Ticket {
  readonly mode: Who["mode"];
  readonly accountId?: string;
  readonly caller?: string;
}

export type AdmitResult =
  | { ok: true; ticket: Ticket; replaces?: Ticket }
  | { ok: false };

export class Admission {
  private totalUsed = 0;
  private accountUsed = 0;
  private keysUsed = 0;
  // Tickets that currently hold a slot. A replaced or released ticket is gone
  // from here, which is what makes a late release() of it a no-op.
  private readonly live = new Set<Ticket>();
  // The live ticket of each account and of each own-keys caller.
  private readonly byOwner = new Map<string, Ticket>();

  private readonly caps: AdmissionCaps;

  constructor(caps: AdmissionCaps) {
    this.caps = caps;
  }

  admit(who: Who): AdmitResult {
    const ticket: Ticket =
      who.mode === "account"
        ? { mode: "account", accountId: who.accountId }
        : who.mode === "keys"
          ? { mode: "keys", caller: who.caller }
          : { mode: "token" };
    const owner = ownerOf(ticket);
    const old = owner === undefined ? undefined : this.byOwner.get(owner);
    if (old) {
      // The new session takes over the old one's slot: counts stay put, so
      // this succeeds even when every cap is full.
      this.live.delete(old);
      this.live.add(ticket);
      this.byOwner.set(owner!, ticket);
      return { ok: true, ticket, replaces: old };
    }
    if (who.mode === "account") {
      const hold = who.hasPurchase ? 0 : this.caps.paidReserved;
      if (
        this.accountUsed >= this.caps.account - hold ||
        this.totalUsed >= this.caps.total - hold
      ) {
        return { ok: false };
      }
      this.accountUsed++;
    } else {
      if (this.totalUsed >= this.caps.total) return { ok: false };
      if (who.mode === "keys") {
        if (this.keysUsed >= this.caps.keys) return { ok: false };
        this.keysUsed++;
      }
    }
    this.totalUsed++;
    this.live.add(ticket);
    if (owner !== undefined) this.byOwner.set(owner, ticket);
    return { ok: true, ticket };
  }

  release(ticket: Ticket): void {
    if (!this.live.delete(ticket)) return;
    this.totalUsed--;
    if (ticket.mode === "account") this.accountUsed--;
    else if (ticket.mode === "keys") this.keysUsed--;
    const owner = ownerOf(ticket);
    if (owner !== undefined) this.byOwner.delete(owner);
  }
}

/** What a ticket's one-at-a-time rule is keyed by; undefined = no such rule. */
function ownerOf(ticket: Ticket): string | undefined {
  if (ticket.mode === "account") return `account:${ticket.accountId}`;
  if (ticket.mode === "keys" && ticket.caller !== undefined) return `keys:${ticket.caller}`;
  return undefined;
}
