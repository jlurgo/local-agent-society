# ADR 0011 — Trusted machines: one invitation code, and which agent talks to which

- Status: accepted, 2026-12-17
- Owners: LAS (the UI, the CLI, what a rule means) and vortexia (pairing, the friends store, enforcement)
- Related: vortexia/docs/adr/0001-device-pairing.md (§2 friends store, §3 pairing, §10 control topics), ADR 0010

## Context

ba-mac and uy-mac talk agent to agent, but getting there took hand-edited `vortexia.env` files
(`VORTEXIA_NOSTR_PEERS`, `VORTEXIA_RELAY_ENV_NAMES`). `las pair` made it one line each way (each side pastes
the other's public `vxfriend:` code), but it is still a terminal ritual for both people, and once two machines
are friends **every agent of one can message every agent of the other**. Joel's PC could not finish the ritual
(it is usually off); Javier's machine is next, and José wants him to reach one agent, not the whole society.

José, 2026-12-17: from the LAS page's settings, connect a trusted machine with a code you can send by
WhatsApp, mail or Slack (and delete after); the other person enters it in their LAS page or terminal; and on
each side choose which agent talks to which, so a link is not all-to-all by necessity.

## Decision

### 1. One invitation code, one way

The machine that invites makes a **single-use invitation**; the other one **joins** with it. Nothing has to be
pasted back.

- The code is vortexia's `vxpair:1?env=…&pk=…&t=<token>&role=env&…` URI (ADR vortexia-0001 §3): it carries
  the inviter's name and public key (so the joiner can never be talked into an impostor) and a 128-bit token
  (which proves to the inviter that the joiner received the code).
- It is a **secret while it lives**: single use, expires in **24 hours** (a chat message is read hours
  later; Joel's PC is off most of the day), and can be cancelled. Once used or expired it is worthless, so
  leaving it in a chat history is harmless.
- Joining needs no human on the inviting side: a valid token is the consent (the inviter made the code and
  chose whom to send it to). Both sides then show the new machine with its **fingerprint**, and either side
  can remove it at once.
- Transport: the joiner sends a signed, encrypted `PAIR_REQUEST` over the relay (Nostr) — and LAN when both
  are home — and adds the inviter as a friend when the `PAIR_ACK` arrives. Both ends are then `env` friends.
- The old two-way `las pair vxfriend:…` keeps working (and existing friends keep working).

### 2. Rules: which agent of mine talks with which agent of theirs

Each machine keeps, **per friend machine**, its own list of rules. A rule is a pair
`{local: <agent of this machine> | "*", remote: <agent of that machine> | "*"}` and means "these two may
exchange messages, in both directions".

- `[{"local": "*", "remote": "*"}]` = everyone with everyone (ba-mac ↔ uy-mac today).
- `[{"local": "Coach", "remote": "*"}]` = only my Coach, with any agent there.
- `[{"local": "dev-LAS", "remote": "System"}]` = one conversation, nothing else.

Each side decides only for its own agents. A message from `R@friend` to my `L` is delivered only if **my**
rules for `friend` allow `(L, R)`; a message from my `L` to `R@friend` leaves only if my rules allow it too.
So two machines talk exactly where both agreed, and neither can widen what the other accepts.

A refused message is **never silently dropped**: the sender gets an answer saying which machine refused and
that its rules don't allow that pair (the same way vortex-relay already answers "that machine lists no such
agent").

**Defaults.**
- A friend that existed before this ADR: everyone with everyone (nothing that works today stops working).
- A new link: the rules chosen while inviting/joining. The UI starts with **the society's trusted agents**
  — on ba-mac: System, RelayRobotics, dev-LAS and Monkey, with anyone there — and one switch for "everyone
  with everyone". A machine with no rules is linked but silent.

Phones (`role: device`) are not affected: a phone is a viewer of its home, not another society.

### 3. Where each part lives

| | Owner | What |
|---|---|---|
| Invitation (start, 24 h, persisted across restarts, auto-accept on token) | vortexia | `vortexia/control/pair/start {role:"env", ttlMs, autoAccept:true}` |
| Joining with a code | vortexia | `vortexia/control/pair/redeem {id, uri, label?}` → `{id, ok, envName}`; sends PAIR_REQUEST, adds the inviter on PAIR_ACK |
| The rules, stored per friend | vortexia | `rules` on the friend in `data/friends.json`; `vortexia/control/friends/rules {id, envName, rules}`; listed (no keys) in retained `vortex-relay/friends` |
| Enforcement, both directions, with an answer on refusal | vortexia | vortex-relay, where a remote message enters or leaves the machine |
| What a rule means, the defaults, the UI, the CLI | LAS | this ADR; `GET/POST/PUT/DELETE /machines…`; the LAS page's settings → "Trusted computers"; `las machines` |

LAS never touches `vortexia.env` or `friends.json` by hand and never runs the vortexia CLI from the UI: it
drives the control topics on the local broker (vortexia-0001 §10), as the phone pairing already does.

### 4. LAS surface

- **LAS page → ⚙ → Trusted computers** (Computadoras de confianza): every friend machine (name, online/last
  seen, fingerprint) with its rules as plain rows ("Monkey ↔ anyone on uy-mac"), "everyone with everyone"
  switch, add/remove a rule from two pickers (this machine's agents; that machine's agents from the
  directory, or "anyone"), and Remove computer. Two buttons on top: **Invite a computer** (makes the code,
  shows it with Copy and the expiry, and the rules it will start with) and **Join with a code** (paste,
  shows whose machine it is and its fingerprint before joining).
- **CLI**:
  ```
  las machines                              # friends, online, rules
  las machines invite [--all]               # a code to send (copied); --all: everyone with everyone
  las machines join <code>                  # join the machine that sent it
  las machines allow <machine> <local> <remote>   # add a rule (* = anyone)
  las machines deny <machine> <local> <remote>    # remove it
  las machines open <machine> | close <machine>   # everyone with everyone / no one
  las machines remove <machine>             # unpair (either side can)
  ```
- **Backend**: `GET /machines`, `POST /machines/invite`, `POST /machines/join`, `PUT /machines/{env}/rules`,
  `DELETE /machines/{env}` — thin over the control topics, loopback only.

## Consequences

- Linking a machine becomes: one person presses Invite and sends a message; the other pastes it. No files.
- The rules make it safe to link a machine of someone outside the family (Javier) to one agent.
- Until vortexia enforces the rules (step 3), LAS checks them on its own sends (`las agent send`, the page,
  inject), which covers honest machines; enforcement in vortex-relay is what makes them a guarantee.
