# As You Wish

**Say what you wish. The app changes while you use it.**

As You Wish is a framework for web apps that an AI builds and improves. People use an app and say, in their own words, what should be different. An AI makes the change while they keep working. Whoever asked gets the new version as soon as it has passed its checks. Everyone else gets it when an owner agrees, in their open page, with today's data.

There is no project, release, test environment or migration to wait for. The wishes are the source code. Everything else can be built again from them.

## What it looks like

The AI built **Customer problems** and **Meeting rooms** from one short request each. The people and records are made up.

| | |
|---|---|
| ![Customer problems: how many are open and late, and a list with who works on each, how urgent it is and when it is due](docs/screenshots/customer-problems.png)<br>Customer problems | ![Meeting rooms: the bookings of two rooms in a week, by hour](docs/screenshots/meeting-rooms.png)<br>Meeting rooms |
| ![The same list of customer problems in dark mode](docs/screenshots/customer-problems-dark.png)<br>Dark mode follows the device | ![Expenses: a form to send one, and a list where a manager approves or rejects them](docs/screenshots/expenses.png)<br>Expenses, the example the AI learns from |
| ![A new app asks what it should do and shows three ideas](docs/screenshots/new-app.png)<br>A new app, before the first wish | ![Manage: a wish with what it changes in who may do what, and buttons to try, share or decline it](docs/screenshots/manage.png)<br>An owner decides what everyone gets |

## Run it

You need Docker with Compose. Write a file `.env`:

```sh
DB_PASSWORD=...         # letters and digits only
ANTHROPIC_API_KEY=...   # from https://platform.claude.com
```

```sh
docker compose up -d --build
docker compose logs app
```

Open the sign-in link in the log and say what the app should do. Invite people under **Manage**. Every member can ask for changes, and each one costs money: set a limit for a month there too. The amounts are estimates, so also set a spending limit in the Claude Console.

## One app, one container

![People reach the container through an HTTPS proxy and sign in with the company. The container calls Claude, other systems and Git, and keeps all data in PostgreSQL outside of it.](docs/container.svg)

- **Each app has its own repository, container and database.** The framework is part of the container.
- **All data is in PostgreSQL or Microsoft SQL Server**, outside the container.
- **People sign in with their company account** (OpenID Connect).
- **Data from other systems is wished for like anything else**, but it waits in a queue until an owner agrees and someone has connected it.
- **Every shared version is written to Git.** The container can be built from there when it is needed, not for every change.

[docs/README.md](docs/README.md) says how to set up each of these.

[docs/versions.md](docs/versions.md) says where the changes of each person are stored, and how the app changes while people use it.

## Develop the framework

You need Node 22.13 or newer and a PostgreSQL for the tests (or an SQL Server in `TEST_DATABASE_URL`). They start real servers and real browsers; only the AI and the company's sign-in are stand-ins.

```sh
npm install && npx playwright install chromium
docker run -d -e POSTGRES_PASSWORD=test -p 127.0.0.1:5433:5432 postgres:17-alpine -c fsync=off -c max_connections=200
npm test   # TEST_DATABASE_URL names another server
```

To run it without a container, set `DATABASE_URL` and `ANTHROPIC_API_KEY`, or sign in with `ant auth login`, and use `npm start`.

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
| Server code | The AI writes none, so there is none to get wrong. People write only what reads other systems. |
| A build step for styles | The apps and the framework's own screens use [Tailwind CSS](https://tailwindcss.com). The server makes the CSS from the class names when it opens a page. Both share one set of colours and parts, in [web/look.css](web/look.css). |
| Code review | People approve wishes and access, not code. |
| A new programming language for AI | Not needed. Models already write HTML and JavaScript well. The only new language is the access rules, because a person must be able to approve those: they are data, always end, and read as sentences. |

## What keeps it safe

- **The AI never sees production data.** It gets the app, the wishes, and what went wrong with made-up records. A version that runs on real records cannot report to the AI at all: the page around it reduces whatever comes out to one of a dozen fixed phrases and a line number, and passes even that on only if the person agrees. What people write in a wish does reach the AI. The box says so, and if a wish contains a name or a whole text that is stored in the app, they are asked first.
- **The rules decide, on the server.** Nothing is allowed unless a rule allows it. A misspelt rule is refused.
- **A private version can add, but never loosen.** Everybody's version must allow it too. That also holds for old data that everybody's version no longer shows.
- **Code from the AI runs locked in.** It has no network, cookies or storage, cannot open anything by itself, and can only save right after the person clicks or types. It never runs on the server.
- **Owners see everything that reached the AI** from a person, because a wish is the way to smuggle in an instruction.
- **Data from other systems needs an owner twice**: once to connect it, and once before anyone but owners sees any of it.
- **Everything people do is logged** in the database, before and after: every record, and everything owners do.

`test.js` attacks each of these. After every test it also compares everything the AI was sent with everything that is stored.

## What it cannot do yet

- No file uploads, payments, scheduled jobs other than reminders by email, or writing to other systems, and nothing computed in secret: what the script works out, the person's browser works out.
- Without company sign-in, people get in with one-time links. There is no password or passkey.
- It runs whole apps. It is not a library for an app you already have: no other site can show it inside its own page. Other systems can read what an owner opens to them, but not write.
- Each app is one process that keeps a copy of its data in memory. An app with 200,000 records of a kind opens in under a second and needs about half a gigabyte of memory. Apps made before lists could be read in parts still read them whole, until someone wishes for pages.
- Rules can keep records unique and keep them from overlapping, but not count or add them up. For example, only the script can notice that a budget is used up.
- A version that runs on real records could in theory signal to one being tried out next to it, for example through timing. Both would have to be written to do that.
- An approved version acts with the rights of whoever uses it. The rules limit that and the log shows it, but the code itself has been checked only by the AI and by its checks.
- Every signed-in person can see everyone's name, and can get the AI to tell them about shared wishes. Do not put secrets in a wish.
- Each wish is built for the one who asked. People can show theirs to others, who can support and try it, but nobody is told when two people ask for the same.
- The log keeps what people delete.
- The buttons around the app are in English. The app itself speaks the language of the wish.
- Tested in Chromium only.

The pictures are made from `docs/*.drawio`. Open those in diagrams.net to change them, and export them as SVG.
