# Game flow

## Room lifecycle

```
Home ──Play global──► name + avatar set ──► Search (countdown, seats fill)
                                              │ full, or the countdown ends (computers fill)
                                              ▼
                                            inGame (global) ──(win)──► roundOver
                                                                         │ Play again ──► Search
                                                                         │ Home ──► Home

Home ──create──► Lobby (host) ◄──join (code)── Home (others)
                   │  guests toggle Ready; host may enable scoring
                   │  anyone may rename or switch avatar set
                   │  host may remove a player, or hand hosting to a connected player
                   │  host: Start (all others ready & connected; open seats? fill with computers)
                   ▼
                 inGame ──(win)──► roundOver
                   ▲                 │ host: Next round ──► inGame (scores kept; reset after a match win)
                   │                 │ host: Back to lobby ──► Lobby (scores and ready flags reset)
                   └─────────────────┘
```

- **Play global** (docs/RULES.md §5.19): the button opens a popup for a name (the one this browser
  last used, if any) and an avatar set; both are required. **Find a match** starts the search and
  opens the search screen (`GlobalSearchPage.tsx`): an oval table with the countdown on the felt,
  inside a gold ring that empties as time runs out, and a seat for each player found, your own at the
  bottom, the empty ones marked "Open seat". Each arrival fills a seat with that player's face and
  name: a bubble with their avatar inside inflates, wobbles and pops, with a soft pop sound. Players
  found together (you join a match that already has people, or several arrive at once) pop in one
  after another, about 0.65 s apart, so the table is seen to fill; once the match is full the rest
  pop quicker, all before the deal. The count and "Match found!" follow what is shown. Under the table an emote bar sends 👋 😂 🔥 😎 😬 🍀 to everyone in the match; each pops up
  over the sender's seat. Beside it (below on phones) is **Color snap** (`ColorSnap.tsx`): tap the
  color of each card before its bar runs out, let wild draw cards pass, and each snap speeds the next
  card up. It keeps your streak and best for this search, and is only a pastime: nothing is sent.
  A rules tip changes every few seconds under it. Once every seat is taken the screen says
  "Match found!", the game and emotes stop, and the table is dealt a moment later. **Cancel** goes back home. A global table
  shows "Global match" instead of a room code, plays one round, and its results offer **Play again**
  (a new search under the same name and avatar set) and **Home**.
- **Group chat** is open to everyone seated in the room, in the lobby and during a game, and never
  leaves the room. Text and emoji, one line up to 300 characters. The lobby shows it in a column at the
  right edge; at the table the side panel is split in half, game log and players above, chat below. Either
  half can be minimized to its header (both start expanded); a minimized chat counts unread lines. Messages take one of six reactions (toggle, shown as counts
  under the message), lines of only emoji are drawn large, and a pill offers the way back down when
  new lines arrive while you are reading older ones.
- **Invite links** (`?join=CODE`) join without asking: under the name this browser last used (kept in
  `localStorage`), or a random one like "Lucky Otter" when there is none or it is taken, with the male
  avatar set. The player can rename and switch avatar set in the lobby; a rename is remembered. An
  invite is used once per page load, so leaving that room (or being removed from it) does not join it
  again. If the join fails, the page says why and makes "Join CODE" the main button, with "Start my
  own room" beside it; only a code the server couldn't find opens the join popup to check it.
- **The landing page** (`HomePage.tsx`) is the brand page: a shuffling deck (two deals, then it
  rests), the rules with small hands-on demos (stacking, the Mercy Rule), every action card and an
  FAQ. The top bar has How to play, Cards and FAQ (from `md`), Join and With friends (from `sm`),
  and Play global; on phones only How to play (as an icon) and Play global. The hero offers Play
  global, Play with friends and Join a room. **Play with friends** opens a lobby at once as host, under the name this browser last used or a
  random one, with the male avatar set and 4 seats; all of it can be changed in the lobby, and
  computers fill the open seats from there. While the server is unreachable, the play buttons read
  "Connecting…" and a line under it says why. **Join a room** opens a popup for the room code (a
  pasted invite link or invite text works too) and an optional name. A typed name is sent exactly,
  with no random fallback, so a held seat can be taken back from another device (docs/RULES.md
  §5.16); join errors show inside the popup. The FAQ in `index.html`'s JSON-LD mirrors the one on
  the page.
- **Filling empty seats:** when the host presses Start with seats still open, a prompt shows the table
  with computers in the open seats. "Add N computers and start" fills them (up to 9); "Start with N
  players" starts as is (only with 2 or more people). A host on their own can start this way.
- With computers at the table, the round ends with no winner once every person is knocked out.
  Computers leave on Back to lobby, freeing their seats for people.
- Joining is only possible in the lobby. During a game, a refresh reconnects with the tab's token. A
  player who drops out is held for the next player to decide: on Wait, they can rejoin from any
  device with the room code and the same name; on Don't wait, they forfeit (docs/RULES.md §5.16).
- Players who leave or time out during a game are marked _departed_ and removed when the next round starts
  or the room returns to the lobby.

## Turn walkthrough

1. The server sends each player `game:state`. Their `validActions` list the playable card ids and say
   whether they may draw, take a penalty, name a roulette color, call UNO or catch someone.
   At the start of every round the cards are dealt first (RULES.md §5.18): one at a time round the table,
   each player's hand and seat count filling as their cards land, and the first discard turned over at the
   end. Until then nothing is open to anyone, and the status line says the cards are being dealt.
2. The player clicks a highlighted card.
   - Wild (except Roulette): the client asks for a color first.
   - Colored 7 with more cards left: the client asks for a swap target first.
   - The client then sends one `game:play-card` with everything included.
3. The server validates and applies the command, increments the version, and broadcasts new projections.
   Clients animate the change; animations never hold up or alter the state. A 7 or a 0 shows each hand
   sliding face down from its old owner's seat to its new one, with a caption naming who swapped.
   The played card also sits on the player's avatar until the next player has finished their move, so
   everyone can see who played what.
   For the next 2 seconds the table pauses (the UNO breather, RULES.md §5.9): only **UNO** can be pressed,
   so a player left on one card can call it before anyone catches them. Then the server re-sends the table
   with the next player's actions open. A play that gives the turn straight back to you (Skip Everyone,
   or a Skip or Reverse with two players) skips the pause, unless it left you on one card.
4. The player may press **Draw** (or the draw pile) at any time on their turn, one card per press. From then
   on only the card drawn last is playable, if it matches. The player can play it or keep drawing; each new
   draw locks the previous one. When the pile is empty it shows as an empty spot ("Empty: draw to
   reshuffle"). The next draw gathers the discards under the top card into a new pile: the heap on the
   felt shrinks to the top card, the new deck riffles, everyone sees a "Reshuffle!" banner and hears
   the shuffle, and then the card comes off the new pile.
5. With a penalty pending, only Draw cards of at least the last value are highlighted. **Take +N** accepts
   the stack.
6. Roulette: the victim gets a color dialog that cannot be dismissed (its **See played cards** button opens
   the cards on the discard pile over it, to check before naming a color), then presses **Draw** once per card.
   Every revealed card is shown face up to the whole table. When the named color appears, the reveal stays
   up for everyone for a few seconds with the matching card shown, then clears, the revealed cards join the
   victim's hand, and play continues with the player after the victim.
7. Knocked out at 25 cards: the player gets a **You're out** dialog. They can keep watching, or ask a
   player still in the round to show them their hand (RULES.md §5.17). The player asked sees the
   request on the table and answers **Show** or **No** whenever they like; play doesn't wait. Once
   shown, the hand takes the place of the viewer's own, live, until either of them stops it.

## After the round ends

When someone wins, the mallet first comes down on every loser at once, knocked-out players included
(players who left are spared). Then the result popup opens with the win fanfare. A round with no
winner, a reload into a finished round and reduced motion go straight to the popup.

The result popup can be closed. The table stays on screen with a bar at the bottom: **Review the table**,
**Results** (reopens the popup) and, for the host, **Next round** and **Back to lobby**. The review
drawer has three tabs: every player's hand, the cards played in the order they landed on the pile, and
the draw pile in draw order. All of it comes from `GameStateView.reveal`, which the server fills only
once the phase is `finished`. A new round replaces the state, so the bar and drawer disappear.

## Event ordering inside one command

For `playCard`:

1. Validate (turn, phase, card in hand, matching/stack rule, wild color, 7 target).
2. Close the UNO catch windows of other players (a new turn began).
3. Remove the card. For Discard All, also remove the other cards of its color and put them underneath.
4. Set the active color, then record the `cardPlayed` event (and the `unoCalled` event if UNO was declared
   with the play).
5. **Empty hand → win** (stop here).
6. Apply the effect: skip, reverse, swap, pass, add to the stack, start roulette, or advance the turn.
7. Finalize: UNO sync, last-standing check, version++, log.

For draw, penalty and roulette commands, the Mercy Rule is checked after **every** card enters a hand.
The one exception is a draw you chose to make that brings you to 25 with a playable card: the phase
becomes `drawing` with `lastChance`, and playing that card is the only legal move (docs/RULES.md §5.13).

## Validation scenarios covered

Automated (`npm test`):

- Deck has 168 unique cards with the exact composition. Setup deals 7 each and ignores opening action cards.
- Matching by color, number and symbol. Wilds play on anything. After a wild only its chosen color matches.
- Draw until playable, then must play that card. Drawing is refused when a playable card is held.
- Reshuffle keeps the top card and the color in play, recycles exactly the cards under it (wilds come
  back colorless), and a penalty that empties the pile carries on from the new one with every card
  accounted for. The fallback when nothing is left to draw.
- Skip and Reverse with three and with two players. Skip Everyone. Discard All placement.
- +2, then +4, then accept, with the turn going to the right player. +10 only answered by +10. Unrelated
  cards and drawing are blocked while a stack is pending.
- Wild Reverse Draw 4 with three players, as a stack response, and the two-player self-penalty plus stacking
  back.
- Roulette: wilds don't count, the right player is next, and it ends when the deck runs out.
- 7 swap (target required, not yourself, a last card wins), 0 pass clockwise and counterclockwise, and
  skipping knocked-out players.
- Mercy at 25 in the middle of a penalty (the rest is void), the last player standing wins, set-aside cards
  return when reshuffled.
- UNO catching, the window closing after the next player acts, declaring with the play or afterwards.
- Seeing a hand once out: only a knocked-out player may ask, only about a player still in; the hand
  reaches the viewer alone and only after a yes; a no or a Stop holds for the round; it ends on a
  knockout, a departure or a new deal; computers agree at once.
- Out-of-turn plays, cards not in hand, a winning Draw card applies no penalty, forfeits, and rejected
  commands that leave the state untouched.
- 120 random complete games (2–6 players) that check all 168 cards are still there after every move and that
  nobody active ever holds 25 or more cards.
- Socket.IO integration: create, join, ready, start. Each player sees only their own cards and token. Late
  joins are rejected. `NOT_YOUR_TURN` and `STALE_STATE` work. A repeated command id runs once. Reconnecting
  restores the seat without duplicating the player, and a bad token is rejected.
- A 3-player game over Socket.IO, played to a winner: UNO armed with the second-to-last card, pressed on
  the last card (then uncatchable), and forgotten (caught for +2), each seen by all three players. The
  `3-player UNO game` workflow runs it on every pull request into `main` or `develop`.

Manual (browser, production build over the LAN address): created a room on `localhost`, joined from a second
tab through the machine's LAN IP, readied up and started. Played a Wild +6 with the color dialog. The target
saw the +6 banner, the right cards were disabled, and Take +6 resolved correctly. A refresh restored the same
seat.
