# ai-coding-framework

People use an app and say, in their own words, what should be different. An AI makes the change while they keep working. Whoever asked gets the new version as soon as it has passed its checks. Everyone else gets it when an owner agrees, in their open page, with today's data.

There is no project, release, test environment or migration to wait for. The wishes are the source code. Everything else can be built again from them.

## Run it

You need Node 22.13 or newer.

```sh
npm install
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
npm start
```

Open the sign-in link it prints and say what the app should do. Invite people under **Manage**.

| Setting | Meaning | Default |
|---|---|---|
| `DB` | The file that holds everything: people, records, versions, log | `app.db` |
| `PORT`, `HOST` | Where it listens | `3000`, `127.0.0.1` |
| `ANTHROPIC_MODEL` | Pins a model | the newest Claude Opus |

One server is one app. For real use, put it behind a proxy that adds HTTPS and passes on the `Host` header, back up the database file, and set a spending limit in the Claude Console, because every member can ask for changes. `node server.js link` makes a new sign-in link for an owner who lost theirs.

`npm test` starts real servers and real browsers; only the AI is a stand-in. It needs `npx playwright install chromium` once.

## How a wish becomes a version

1. Someone writes a wish. The AI gets the app, the earlier wishes and this one.
2. It answers with a change to the four parts of an app: what is kept and who may do what (`model`), the page, its script, and checks that prove the wish works.
3. The browser of the person who asked tries the result. It opens it in every role on made-up records, and runs every check, old and new. What fails goes back to the AI, up to four times.
4. Then it opens the version on a copy of today's records. What fails only there stays with the person, who can let the AI know one sentence such as “TypeError in line 12 of the script”, or drop the wish.
5. That person now has the new version, with the real data. They can undo it.
6. An owner sees the wish word for word, and every change in who may do what as a plain sentence. They can try it on a copy, share it with everyone or decline it. Going back to any earlier version takes one click and loses no data.

## Old limits, and what replaces them

| Old limit | Here |
|---|---|
| Development and use are different phases | The app changes while people use it. |
| Everyone has the same version | A change starts with the one person who wanted it. |
| A test environment with test data | Every change is tried by the browser that will run it. The records for it are made up from the rules: whatever the rules let people save is in there, empty, longest, oldest and strangest. |
| Database migrations | A name keeps one meaning forever, in every version. Old and new versions work on the same data side by side. |
| Merging code | When everyone's version moves on, the same wishes are built again on top of it. |
| Server code | There is none to write, so there is none to get wrong. |
| Code review | People approve wishes and access, not code. |
| A new programming language for AI | Not needed. Models already write HTML and JavaScript well. The only new language is the access rules, because a person must be able to approve those: they are data, always end, and read as sentences. |

## What keeps it safe

- **The AI never sees production data.** It gets the app, the wishes, and what went wrong with made-up records. A version that runs on real records cannot report to the AI at all: the page around it reduces whatever comes out to one of a dozen fixed phrases and a line number, and passes even that on only if the person agrees. What people write in a wish does reach the AI. The box says so, and if a wish contains a name or a whole text that is stored in the app, they are asked first.
- **The rules decide, on the server.** Nothing is allowed unless a rule allows it. A misspelt rule is refused.
- **A private version can add, but never loosen.** Everybody's version must allow it too. That also holds for old data that everybody's version no longer shows.
- **Code from the AI runs locked in.** It has no network, cookies or storage, cannot open anything by itself, and can only save right after the person clicks or types. It never runs on the server.
- **Owners see everything that reached the AI** from a person, because a wish is the way to smuggle in an instruction.
- **Everything is logged** in the database, before and after: every record, and everything owners do.

`test.js` attacks each of these. After every test it also compares everything the AI was sent with everything that is stored.

## What it cannot do yet

- No email, file uploads, payments, scheduled jobs or connections to other systems, and nothing computed in secret: what the script works out, the person's browser works out.
- Sign-in is by one-time links. There is no company sign-in and no password or passkey.
- One process with one SQLite file. Lists are read whole, so it suits up to some ten thousand records of a kind.
- Rules cannot compare records with each other, except to keep them unique. For example, only the script can notice that two bookings overlap.
- A version that runs on real records could in theory signal to one being tried out next to it, for example through timing. Both would have to be written to do that.
- An approved version acts with the rights of whoever uses it. The rules limit that and the log shows it, but the code itself has been checked only by the AI and by its checks.
- Every signed-in person can see everyone's name, and can get the AI to tell them about shared wishes. Do not put secrets in a wish.
- The log keeps what people delete.
- The buttons around the app are in English. The app itself speaks the language of the wish.
- Tested in Chromium only.
