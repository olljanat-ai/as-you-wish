# Where changes are stored, and how the app changes while people use it

## The short answer

- **A change made for one person is a row in the database**, in the table `app_version`. The person's row in `app_user` points to it. Nothing is stored in their browser, in the container or in Git.
- **The app is data, not installed code.** To change it, the server stores another version and changes a pointer. Nothing is built, no file changes and nothing restarts.

## What is stored where

All of these are tables in the PostgreSQL database of the app.

| Table | What a row is | Columns that matter here |
|---|---|---|
| `app_version` | One version of the whole app, and the wish it came from | `id`, `parent` (the version it builds on), `user` (who asked), `request` (the wish), `state`, `app` |
| `app_user` | A person | `version`: their own version. Empty means they have the one everybody has. |
| `app_live` | One moment when a version was shared with everyone | `version`, `user` (the owner who shared it), `at`. The newest row is what everybody has. |
| `app_record` | One record people have saved, such as an expense | `kind`, `data` |

The column `app` holds the complete app as one JSON text with four parts:

| Part | What it is |
|---|---|
| `model` | What is kept, and who may do what |
| `page` | The HTML, with Tailwind classes for the look |
| `js` | The script |
| `checks` | The steps that prove each wish works |

For example, everybody has version 2. Anna asked for a comment field and has version 3. Bob asked for nothing:

| `app_user` | `version` | Sees |
|---|---|---|
| Anna | 3 | version 3, which builds on 2 |
| Bob | empty | version 2 |

To look at it yourself:

```sql
-- who has a version of their own, and what they asked for last
SELECT u.name, v.id, v.parent, v.request FROM app_user u JOIN app_version v ON v.id = u.version;
-- what everybody has
SELECT version FROM app_live ORDER BY n DESC LIMIT 1;
```

Only read these tables while the app runs. It works on a copy in memory and would not notice a change.

## Personal versions, shared data

Only the app differs between people. The records are the same for everyone.

- **A new field that only Anna has** is saved in the same record as everything else. Bob's version does not show it, and keeps it when he saves the record.
- **A personal version never gives more rights.** What she does must be allowed by her version and by the one everybody has.
- **Owners see every personal version** and its wishes under **Manage**.

What happens to a personal version:

| Event | What changes in the database |
|---|---|
| Anna makes another wish | A new row that builds on her version, and her pointer moves to it |
| She presses **Undo** | Her pointer moves back to the version before |
| An owner shares it | A new row in `app_live`. Her pointer is emptied, because everybody has it now |
| An owner declines it | Her pointer is emptied. The row stays, marked as declined |
| Everybody's version moves on without hers | Her wishes are built again on top of it, as a new row. Until that is ready, she keeps the old one |

Git gets only shared versions. So personal versions are lost if the database is lost, and a backup of the database has them all.

## How the app changes while it is in use

![A wish goes through the server to Claude. The browser of the person who asked tries the result out of sight, and then that person has the new version. Everyone else goes on with the old one until an owner agrees and the server points everyone to the new one.](change.svg)

The container has two kinds of code:

| | The framework | The app |
|---|---|---|
| Who writes it | People | The AI |
| Where it is | Files in the container, read-only | Rows in the database |
| Where it runs | On the server, and in the page around the app | Only in people's browsers, in a locked frame |
| Changing it needs | A new container | A new row |

1. **The page of the framework loads first.** It asks the server which version this person should have, and asks again whenever the server says that something has changed. That is their own, or else the one everybody has.
2. **It opens that version in a frame**, from the address `/app/<number>`. The server puts the page together from the row in the database, and makes the CSS for its Tailwind classes at that moment.
3. **A wish becomes a new row.** The server sends the AI the current app and the wishes. The AI answers with new parts, or with small edits to the old ones. The server applies them to a copy, never to the version people are using.
4. **The browser of the person who asked tries it out of sight.** If it passes, the pointer of that person moves.
5. **The next time the page asks, which is at once, it gets another number.** It loads the new frame beside the old one and then removes the old one. Whoever is in the middle of something gets a button instead, and keeps what they typed.
6. **When an owner shares a version, the same happens to everyone.**

The server never runs the app's code; to the server it is only text. The rules in `model` are data too. The server reads them for every request, so new rules count from the moment the pointer moves. That is why a change needs no restart, and why a mistake by the AI cannot stop the server.

Old rows are never changed or deleted once a version is in use. So going back only moves a pointer, and no data is lost.

A new container is needed only for what is not the app: a new version of the framework, or a new [data source](README.md#data-from-other-systems).
