# Placing a whole prepared place

`cyberspace-mcp prepared` puts a place you made on paper into cyberspace in one go, from afar. One private file says where it is and lists its pieces: shards, hidden sounds, gravity wells, Auroras and blueprint cards, each with the height of the bag it goes in.

It is a command for the person at the machine, not a tool for an agent, so the place never enters a chat. What it prints can be passed on: it calls a piece by its number and never says a coordinate, a name or a word of the plan. Anything more goes into a folder beside the plan. It does name that folder, so give the plan's file a name that says nothing.

## The four commands

```
cyberspace-mcp prepared check  place.json
cyberspace-mcp prepared place  place.json --state <folder> --as <npub> --confirm <fingerprint>
cyberspace-mcp prepared status place.json --state <folder>
cyberspace-mcp prepared down   place.json --state <folder>
```

**check** is a dry run. It sends nothing and needs no key. It builds every bag as it would be sent, signs it with a key made for this one look and thrown away, and serves it from a relay that exists only inside the program. Then it reads the place back, walks it with the `playtest` stranger, draws it with `scene`, and prints:

- each bag in the order it would go out: its height, its pieces, its size;
- pieces that do not read back or that nobody on the walk finds, and shards the app would cut at their cube's walls;
- the plan's fingerprint, unless a PROBLEM stands in the way.

The pictures and the full words are in `place.json.check/`. With `--state` it also says how many bags would change against what that key has placed.

A piece in a bag wider than h12 is such a problem: a player's scan reads no wider, so nobody would find it.

**place** needs three things said: the folder that holds the key (`--state`), whose key that is (`--as`), and the fingerprint (`--confirm`). It never makes a key. A change to the plan, to a file it names, to its relays or to what is allowed changes the fingerprint, so what goes out is what was checked. Before anything is sent it:

- looks at the rooms the plan enters for the first time, and the wider cubes around its pieces, to h16. If somebody else has things there it stops and lists them by kind and number. `--beside <code>`, which it prints, goes on beside them; the code covers what is there now, so anything new stops it again;
- fetches each sound's file and opens it;
- reads the key's own bags there from every relay, and carries every entry that is not the plan's forward;
- saves the exact events it will write over, beside the plan;
- signs every event and keeps it in the key's folder.

Then the events go out one at a time, each taken by the first relay itself before the next: the large shards' objects, which nobody can find without their bag; the bags, from the smallest cube to the widest; and the card's bag last.

If it stops part way, run the same command again. It goes on with the same signed events, so nothing is placed twice. A piece that was moving between two bags is known to be in both until the old one is written without it.

At the end every relay is asked for every bag. One that lacks a bag, or has an old version, is sent it once more, and named if that does not help. The command then fails, as it does when a piece does not read back.

**To change the place**, edit the plan and run check and place again. Pieces are told apart by their `id`, and only bags whose pieces changed are written. A piece that moves keeps its name for comments, except a large shard that moves to another cube.

**down** says what stands and prints a code. With `--as` and `--confirm <code>` it takes everything down: the card first, then from the widest bag in. It goes to the relays the place was sent to, whatever the plan names now, and says "taken down" only when none of them serves an old bag any more. It needs only the plan's `id`: a plan that has changed or lost its files will do, and so will the id itself in its stead. Wells and Auroras are marked picked up and stay in their bag, as DECK-0010 asks, so an old copy cannot bring them back.

**To put a place back**: every change and every `down` first saves what was there in `place.json.saved/<time>/`. `events.json` holds the exact events. `plan.json` is the plan they came from, whole, needing no other file: check it and place it.

## When it stops

When something is unsure it stops, sends nothing more, and says why. It never takes a thing for gone because an answer did not name it.

- **A relay does not answer.** Every relay the place is on has to, before a bag is written. A second relay that is gone for good therefore keeps the place as it is until it is back. `down --without <relay>` takes the place down on the others and leaves that one out. It says what stays up there, for anyone who reads that relay, and fails until a later `down` without it has cleared that one too. The first relay cannot be left out.
- **The answer to a bag was lost.** It may be there though the relays say it is not. It stays in the record until a newer version of it, or a request to delete it, is taken.
- **The relays say a bag is not there, or give an older version** than the last one this key is known to have sent, by this command or by the server's own tools. Only the key's own request to delete it, held by a relay, counts as gone. When the newer version is one the server's own tools signed, and this command cannot tell whether a relay ever had it, it prints `--edited <code>`: that goes on without it, and what only that version held is lost. Starting that server sends it instead, if it never went out.
- **Something else with the same key changed the place**, such as the app. It counts what was changed in its bag and what left it. `--edited <code>`, which it prints, goes on: what was changed is written over or taken down, and what left its bag is let go. If that was moved to another cube, it still stands there. A well or an Aurora of the key's own in the same room is never taken for the plan's. When an old copy of a bag is written back while a run goes on, it says so, and the same command again puts it right.
- **The plan names other relays** than the place is on. Take it down first, then place it anew. A place that had wells or Auroras stays on its relays: their rooms' bags are never deleted.
- **The record in the key's folder is damaged.** Put the `prepared` folder back from a backup.

A relay's own words go into `place.json.check/relay.txt`, not onto the screen.

## The key and its folder

Give a place a key of its own, in a folder no agent's server is started on. An agent has the key in its own folder, so it could come upon the place and speak of it. `check` and `place` refuse a folder a server has run on; `status` and `down` still work there, so nothing is ever stranded. `cyberspace-mcp init --client none --no-publish --state <folder>` makes a key and sends nothing. Without `--no-publish`, `init` publishes a profile with the new key to the relays and starts a server in the folder once, so the key is known before the place is, and `place` refuses the folder.

If a server is started on the folder later all the same, its tools leave the place alone. The folder's `keys/apart.json` names the bags the place writes, with the time of their newest version and nothing else: no key, no cube, nothing of what they hold. The tools do not list, open, move, delete or write those bags, and do not say that there are any. An agent that goes to the place itself sees what any visitor sees. One that hides something there, in the very cube of such a bag, is told that this bag is not written by the tools. A server on another folder with a copy of the same key knows nothing of this.

## The plan

```json
{
  "format": "cyberspace-prepared-place-1",
  "id": "a-name-only-you-know",
  "anchor": { "x": "...", "y": "...", "z": "...", "plane": 1 },
  "relays": ["wss://relay.onosendai.tech"],
  "pieces": [
    { "id": "floor", "type": "shard", "file": "floor.json", "at": [0, 0, 0], "height": 9 },
    { "id": "lamp", "type": "shard", "piece": "kit/lamp", "at": [4, 2.5, 4], "height": 5, "turn": 90 },
    { "id": "hum", "type": "sound", "file": "hum.mp3.sound.json", "title": "Hum", "at": [2, 0, 2], "height": 9, "autoplay": true, "loop": true, "fade": 10, "fadeEnd": 20 },
    { "id": "pull", "type": "well", "at": [100, 0, 0], "cores": 4, "strength": "1" },
    { "id": "sky", "type": "aurora", "at": [0, 50, 0], "color": "#3a2fd0" },
    { "id": "print", "type": "card", "file": "record.json", "at": [1, 1, 1], "height": 10 }
  ],
  "walk": [[0, 0, 0], [100, 0, 0]],
  "views": [{ "view": "back" }]
}
```

- `at` is an offset in gibsons from the anchor, as numbers or, for long ones, decimal strings. A shard may stand at part of a gibson.
- A shard is a `file` with its SNO payload, an `object` (the payload itself) or a `piece` of an installed kit, with `turn` and `scale` as `place_layout` takes them.
- A well and an Aurora count only in the bag of their h12 room, so they take no height.
- A card's `file` is the creator's signed record (kind 33343). It goes in unchanged.
- `walk` is where the playtest stops. Without it, it stops once in every piece's cube.
- `views` are `scene` shots, each with an optional `origin`.
- `relays` defaults to the server's own. The first is the one that must take every event.

## Sounds

`cyberspace-mcp prepared seal-sound hum.mp3 --type audio/mpeg` seals a sound on this machine. It writes the sealed file, named by its hash, and `hum.mp3.sound.json` for the plan. It uploads nothing: a file server is public and wants a signature, so that step is yours. Put the file's address in the `url` once it is up.

## Wells, Auroras and cards are off

ONOSENDAI has a player mine the cores of a well, win an Aurora and find a card, and place each from within 16 gibsons. DECK-0010 asks none of that of a writer, and no reader can tell. So whether a prepared place may have them is the owner's to say, and until then `place` refuses a plan that holds any. `--allow wells,auroras,cards` turns each on by name.

## What it keeps quiet, and what it can't

A bag it makes says nothing in public of its height, its place or what is in it, and carries `no-broadcast`, which asks Cyberspace TV not to show it. Nobody moves, and no hop, hint, riddle or cairn is written. A relay still sees which key wrote how many bags and when, the address they came from, and the hashes that stand for the cubes. Someone who already suspects a place can check it against those. Use a key of its own.

## What it does not do

- Doors, chests, items and messages: place them with the server's tools.
- Check a card's sheet beyond its signature, size and tags: open the card in the app.
- Judge wells, Auroras and cards in the playtest or draw them in the pictures.
- Notice every small thing of someone else's. It looks in every cube down to h9 of the rooms the plan enters, in the h13 to h16 cubes around its pieces, and in the smaller cubes they stand in, 4,096 of those at most.
- Check a second relay for the objects of large shards: only for the bags.
- Undo a wrong clock. If this machine's clock was far ahead when a bag was sent, that bag cannot be written again until that date has passed.
