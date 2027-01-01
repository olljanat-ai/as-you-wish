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

Every member can ask for changes, so set a spending limit in the Claude Console. `node server.js link` makes a new sign-in link for an owner who lost theirs.

`npm test` starts real servers and real browsers; only the AI is a stand-in. It needs `npx playwright install chromium` once.

## Run it on a shared web server

![The web server passes each host name on to one process with its own database file. Only that process calls the Claude API, and the records people have saved are never sent.](docs/server.svg)

One copy of this code runs any number of apps, next to the other sites on the server. Each app is one process with its own database file, people and host name. It needs about 75 MB of memory, and 100 open pages use less than 5 % of one processor core.

You need Node 22.13 or newer, and the right to add a service and a site. Hosting that only runs PHP is not enough.

**Once for the server:**

```sh
git clone https://github.com/olljanat-ai/ai-coding-framework /opt/ai-apps
cd /opt/ai-apps && npm ci --omit=dev
```

```ini
# /etc/systemd/system/ai-app@.service
[Unit]
Wants=network-online.target
After=network-online.target

[Service]
WorkingDirectory=/opt/ai-apps
ExecStart=/usr/bin/node server.js
EnvironmentFile=/etc/ai-apps/%i.env
Environment=DB=/var/lib/ai-apps/%i/app.db
StateDirectory=ai-apps/%i
StateDirectoryMode=0700
# Each app gets a user of its own, which can write only to the folder above.
DynamicUser=yes
User=ai-app-%i
ProtectHome=yes
Restart=always

[Install]
WantedBy=multi-user.target
```

**Once for each app**, here `club`:

```sh
# /etc/ai-apps/club.env (chmod 600, because of the key)
PORT=3001
ANTHROPIC_API_KEY=...
```

```nginx
# /etc/nginx/conf.d/club.conf
server {
  listen 443 ssl;
  server_name club.example.com;
  ssl_certificate /etc/ssl/club.pem;
  ssl_certificate_key /etc/ssl/club.key;
  location / {
    proxy_pass http://127.0.0.1:3001;
    proxy_set_header Host $host;
  }
}
```

```sh
systemctl enable --now ai-app@club
systemctl reload nginx
journalctl -u ai-app@club   # shows the sign-in link: put https://club.example.com in place of http://localhost:3001
```

- HTTPS and a host name of its own are required. A folder of another site does not work: browsers keep apps apart by host name.
- Back up with `sqlite3 /var/lib/ai-apps/club/app.db ".backup club.db"`. To restore, stop the app and use `.restore` in place of `.backup`. Do not copy the file itself, in either direction: what was saved last is in a second file next to it.
- Only a new version of this framework needs a restart: `git pull && npm ci --omit=dev && systemctl restart 'ai-app@*'`. An app is away for less than a second, and nobody loses what they are typing.

## How a wish becomes a version

![A wish goes through the server to Claude. The browser of the person who asked tries the result out of sight, and then that person has the new version. Everyone else goes on with the old one until an owner agrees and the server points everyone to the new one.](docs/change.svg)

A version is a row in the database, and sharing it only changes which row everyone gets. So nothing is built, no file on the server changes and nothing restarts.

1. Someone writes a wish. The AI gets the app, the earlier wishes and this one.
2. It answers with a change to the four parts of an app: what is kept and who may do what (`model`), the page, its script, and checks that prove the wish works.
3. The browser of the person who asked tries the result. It opens it in every role on made-up records, and runs every check, old and new. What fails goes back to the AI, up to four times.
4. Then it opens the version on a copy of today's records. What fails only there stays with the person, who can let the AI know one sentence such as “TypeError in line 12 of the script”, or drop the wish.
5. That person now has the new version, with the real data. They can undo it.
6. An owner sees the wish word for word, and every change in who may do what as a plain sentence. They can try it on a copy, share it with everyone or decline it.
7. Every open page shows the new version within about two seconds, without being loaded again. Whoever is working in the app at that moment keeps their page, with what they have typed, and gets a button for the new version instead.

Going back to an earlier version loses no data. It is tried first as well: if it cannot handle what may have been saved since, the owner is told and decides.

## Old data in new versions

![Three versions read and write the same records. A field that an older record lacks is empty. A version that turns the field answer into a number is refused.](docs/data.svg)

There are no migrations. Records are kept under names, and a name keeps its type and its meaning forever. So old and new versions can use the same records at the same time.

| A wish that … | What happens to the data |
|---|---|
| adds something | Nothing. Old records have the new field empty. Every version is tried on made-up records with such gaps first. |
| calls something by another name | Nothing. Only the text on the screen changes. |
| changes the type or the meaning of something | The old values stay under the old name, and new ones get a new name. The server refuses a new type for an old name. The AI is told to show the old value where the new one is missing. |
| removes something | It is no longer shown, but stays stored. |

Nothing rewrites all old records in one go. Old values are carried over one at a time, when someone fills in the new field. For example, when a contact list was to keep first and last names apart, Claude went on showing the old contacts and gave each a button that suggests how to split its name.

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
- It runs whole apps. It is not a library for an app you already have: no other site can show it inside its own page, other systems cannot call it, and people sign in to each app separately.
- Each app is one process with one SQLite file, which must be on a local disk. Lists are read whole, so it suits up to some ten thousand records of a kind.
- Rules cannot compare records with each other, except to keep them unique. For example, only the script can notice that two bookings overlap.
- A version that runs on real records could in theory signal to one being tried out next to it, for example through timing. Both would have to be written to do that.
- An approved version acts with the rights of whoever uses it. The rules limit that and the log shows it, but the code itself has been checked only by the AI and by its checks.
- Every signed-in person can see everyone's name, and can get the AI to tell them about shared wishes. Do not put secrets in a wish.
- The log keeps what people delete.
- The buttons around the app are in English. The app itself speaks the language of the wish.
- Tested in Chromium only.

The pictures are made from `docs/*.drawio`. Open those in diagrams.net to change them, and export them as SVG.
