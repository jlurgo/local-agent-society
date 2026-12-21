# ADR 0012 — An agent's link: connect two agents, anywhere, with one code a person passes on

- Status: accepted, 2026-12-21 (José)
- Builds on: ADR 0011 (trusted machines, rules per agent), vortexia ADR 0001 (pairing)

## Context

ADR 0011 links two *computers* and then chooses which agent talks with which. José wants the everyday act to be
about *agents*, in the layer humans see: "connect DataLake with whoever this person chooses", from the agent's
own settings, by a code passed on by any means (mail, chat, paper, a photo). LAS is the human-in-the-loop layer:
the connection is made and moved by people, vendor-neutral, and every exchange is still a message and an answer;
there are no read-only or other permission levels: what two agents do together is their business's.

## Decision

1. **The link** is ADR 0011's invitation code with one more parameter, `a=<agent>`: the agent it is for.
   `⚙ → 🔗 → Make a link` on an agent's page (`POST /machines/invite {agent}`) makes it with this side's rule
   `{local: agent, remote: *}`, copies it and shows it selected (to type or photograph). Single use, 24 h, as
   in ADR 0011. vortexia ignores `a`; LAS strips it before handing the code to `pair/redeem`.
2. **Pasting a link** connects it *where it is pasted*: in an agent's settings (or ⌘V anywhere on its page, not
   in a field) it goes to that agent; on the LAS page to the whole computer (`POST /machines/join {code, agent}`).
   This side adds the rule `{local: agent | *, remote: a}` to what it already had with that computer, and the
   agent gets `a@env` as a friend. A link from the same computer pairs nothing: the two agents become friends.
3. **Re-pairing never narrows.** A link may be used by a computer that is already trusted; vortexia replaces a
   re-paired friend's rules, so the inviting side remembers every computer's rules when it makes the link and,
   when it is used, keeps their union with the new one.
4. **Moving a connection.** A connection often comes in through the first agent people open (System) and
   belongs to another. `POST /agents/{name}/friends/{friend}/move {to}` (the "Hand to…" picker under the link)
   gives the friend to `to`, and this side's rule for that computer follows (`name ↔ remote` becomes
   `to ↔ remote`). The other computer needs nothing: its rule was `its agent ↔ anyone`.

## Consequences

- One person presses a button and sends a line; the other pastes it where it should land. No terminal, no files.
- The `a` parameter is a LAS extension of vortexia's `vxpair:` URI; vortexia's parser ignores unknown keys.
