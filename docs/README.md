# As You Wish: one app, one container

![People reach the container through an HTTPS proxy and sign in with the company. The container calls Claude, other systems and Git, and keeps all data in PostgreSQL outside of it.](container.svg)

Each app has its own repository, container and database. The container holds the framework and is read-only. You can delete it at any moment: the data is in PostgreSQL or Microsoft SQL Server, and the app is in Git.

[versions.md](versions.md) says where the changes of each person are stored, and how the app changes while people use it.

## Start an app

1. Make a repository for the app from this one, with “Use this template” or a fork. Keep it private if the app is.
2. Write a file `.env` next to `compose.yaml`. It never goes into Git or into the image.

   ```sh
   DB_PASSWORD=...            # letters and digits only, because it becomes part of an address
   ANTHROPIC_API_KEY=...
   ```

3. Run `docker compose up -d --build`, then `docker compose logs app`. Open the sign-in link it prints.

Compose starts PostgreSQL as well, and keeps its data in a volume. To use a database server you already have, run only the image and set `DATABASE_URL`:

```sh
docker build -t club .
docker run -d --name club --restart unless-stopped --env-file .env -p 127.0.0.1:3000:3000 --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges club
```

Both containers run as an ordinary user, without any capabilities, and cannot write to their own files. In Kubernetes this fits the strictest level, `restricted`:

```yaml
securityContext: { runAsNonRoot: true, runAsUser: 1000, readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: [ALL] }, seccompProfile: { type: RuntimeDefault } }
# and an emptyDir at /tmp
```

For other people, put an HTTPS proxy or ingress in front that passes on the `Host` header. The app needs a host name of its own. Each open page keeps one connection to `/events`, over which it hears of changes. Let the proxy pass it on without collecting it first. If that does not work, pages ask every 1.5 seconds instead.

The app sends its security headers itself, so the proxy should neither remove them nor add CORS headers. Without CORS headers, browsers let no other site read anything from the app.

| Setting | Meaning |
|---|---|
| `DATABASE_URL` | `postgres://user:password@host/database?sslmode=verify-full` or `mssql://user:password@host:1433/database`. One database for each app. Compose sets it. |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | The key, and a model if it should not be the newest Claude Opus |
| `AI_PRICE` | For the estimate of what wishes cost: dollars for a million tokens of input, cache writing, cache reading and output. `4,5,0.2,20` if not set. |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_OWNERS` | Company sign-in, see below |
| `OIDC_GROUPS`, `OIDC_SCOPE` | The claim that holds the groups (`groups`), and what to ask the provider for (`openid profile email`). Some, such as Okta, need `groups` added there. |
| `GIT_REMOTE`, `GIT_BRANCH`, `GIT_TOKEN`, `GIT_USER` | Where the app is written to, see below |
| `SMTP_URL`, `MAIL_FROM`, `APP_URL` | For messages by email: the mail server, such as `smtps://user:password@mail.example.com`, who they come from, and the address of the app for the link in them. Without these, nothing is sent and owners see why. |
| `MAIL_WAIT`, `TZ` | How many seconds to collect messages for one email (60), and the time zone for reminders, such as `Europe/Helsinki`. They go out at 8 in the morning. |
| `METRICS_KEY`, `LOG` | For monitoring, see below |
| `PORT`, `HOST` | Where it listens. In the image: `3000`, `0.0.0.0` |

## Company sign-in

Works with any OpenID Connect provider, such as Entra ID, Okta, Google or Keycloak.

1. Register a web app there, with the redirect address `https://club.example.com/sso/back`.
2. Set the issuer, client and secret. For Entra ID the issuer is `https://login.microsoftonline.com/<tenant id>/v2.0`.
3. Set `OIDC_OWNERS` to the email addresses of the first owners, separated by commas. They can make others owners under **Manage**.

- **Roles can come from groups.** Under **Manage → People** an owner writes which groups give a role. Someone who leaves the group loses the role at the next sign-in. Let the provider put the groups into the ID token. Entra ID sends their IDs, not their names, and should be set to send only groups assigned to the app.
- **The provider decides who gets in.** Everyone it lets through becomes a member. To limit that, assign the app to a group there.
- **Sign-in links are switched off**, so there is no way in that the company does not control.
- **A sign-in ends after 12 hours.** Whoever leaves the company is out by then. An owner can remove someone at once.
- **Only use a provider where people cannot choose their own email address**, because that is what makes someone an owner. An address the provider marks as not verified does not count.
- **If sign-in is broken**, `docker kill -s USR2 club` prints a link for an owner in the log. It works once, within an hour.

## Messages by email

Anyone can wish for them, for example “Tell managers about new expenses” or “Remind people a day before their task is due”.

- **An owner approves each message as a sentence** before it is sent for the first time, just like access: “expense: anyone with the role manager gets the message “A new expense waits” when one is added”.
- **An email holds only such sentences and a link**, never what a record holds. It goes only to people who may see the record at that moment, and not to whoever made the change.
- **The address comes from the company account.** Without company sign-in, people write their own under their name. Everyone can turn messages off.
- **The connection to the mail server must be encrypted**, except to one on the same machine. What cannot be sent is tried again for two days.

## Name, colour and logo

An owner sets them under **Manage → Name, colour and logo**, and everyone sees them at once. Buttons and links in the app take the colour too. If it would be hard to read, the nearest one that is not is used, one for light and one for dark mode. The sign-in page stays plain, so that strangers do not learn whose app this is. This is kept in the database, not in Git.

## People with their own AI subscription

Someone who pays for an AI can use that for their wishes. Nothing then goes through the key of the app, and it costs the app nothing.

1. An owner allows it for that person under **Manage → People**.
2. The person presses **Use my own subscription** under their name, saves `my-ai.mjs` and runs it with the key that is shown. It needs Node and one of these tools, signed in.
3. While it runs, it fetches the wishes of this one person and lets the tool answer them. When it does not run, the wishes wait, or the person goes back to the AI of the app.

| Start it with | Tool | Good to know |
|---|---|---|
| `node my-ai.mjs https://app.example.com claude` | [Claude Code](https://code.claude.com) | Uses the newest Opus. |
| `… codex` | [Codex](https://developers.openai.com/codex) | Uses the sign-in with ChatGPT and the usual model of Codex. Your `AGENTS.md` for all projects still applies. |
| `… opencode` | [OpenCode](https://opencode.ai) | Uses the provider and model you have chosen there. Your `AGENTS.md` for all projects still applies. Keeps the wish in its history. |
| `… copilot` | [GitHub Copilot CLI](https://docs.github.com/copilot/how-tos/copilot-cli) | Has instructions of its own that cannot be replaced, only added to. Keeps the wish in its history. |

A model can follow as the last word, such as `codex gpt-5.5`. The instructions for the AI are written for and tried with Claude. Another AI can need more attempts, but its answers pass the same checks.

- **The tool gets only text.** It is started without files, commands, web search or other tools, so a wish can do nothing on the computer. OpenCode and Copilot still start the MCP servers and hooks you have set up, but the AI cannot use them.
- **The app never sees the sign-in of the tool.** Anthropic [does not allow](https://code.claude.com/docs/en/legal-and-compliance) an app to take it in or to send requests through it for others. Here everyone runs the original tool themselves, for their own wishes only. Ask the company behind your tool if you are not sure that this fits your use.
- **Allow it only for people you trust.** They can read the wishes the app was made from, and could send another answer than the AI gave. What they send is checked and locked in like every other answer, and an owner sees where it was made before sharing it.
- **The key only opens this.** It reaches no records. It ends when the person signs out or is removed, and with company accounts 12 hours after their last sign-in.

## Data from other systems

Anyone can wish for it, but nothing gets connected because of a wish.

1. Someone asks, for example, “Let people pick the customer from our CRM”.
2. The AI builds nothing. It writes down which system, data and fields are needed, and the wish waits under **Manage → Data from other systems**.
3. An owner declines it, or has it connected: someone adds a file to `sources/` in the repository of the app, and the container is built and deployed again.
4. The owner presses **It is connected, build it**. Now the AI gets the name and the fields of the source, and the wish goes its usual way.

The name of the file becomes the name of the data. This is `sources/customer.js`:

```js
export default {
  about: 'Customers from the CRM',
  fields: { name: { type: 'text', required: true, max: 200 }, city: { type: 'text' } },
  minutes: 15, // how often it is read
  async read() {
    const res = await fetch('https://crm.example.com/customers', { headers: { authorization: `Bearer ${process.env.CRM_TOKEN}` } });
    if (!res.ok) throw new Error(`the CRM answered ${res.status}`);
    return (await res.json()).map(c => ({ id: c.id, name: c.name, city: c.city }));
  },
  // Can be left out. The same from the test side of that system: this is what the AI works with.
  async readTest() {
    return [{ id: 't1', name: 'Test customer', city: 'Testville' }];
  },
};
```

- **This is the one place for code on the server**, so people write and review it. It can use every setting of the container, so put its key in `.env` too.
- **Fields** can be `text`, `number`, `bool`, `date`, `time` or `choice`. Every row needs an `id` that stays the same.
- **The app only reads it.** Nobody can change these records here, and nothing is written back.
- **Only owners see new data until it is shared.** This also holds for a new field of a source that is already in use, and for whoever asked.
- **The AI never gets the real records.** It gets the names, the fields and what `readTest` gives, which should come from a test system with a key of its own. New versions are tried on that data. Without `readTest`, records are made up.
- **Test data that is real is refused.** If even one record is the same as a real one, none is used, and owners see why. This finds a mixed-up address, but not a copy where somebody changed a letter in each row. So never fill a test system with real people.
- **Everyone can switch to test data** in the top bar. They then see their version with exactly the data the AI works with, as whichever role they choose, and can do anything there: nothing is kept.
- **If a read fails or one row is wrong**, the last good records stay, and owners see why.

## Other systems that read from the app

An owner can make a key under **Manage → What other systems may read**, for example for a reporting tool. It opens exactly the kinds and fields that are ticked:

```sh
curl -H "Authorization: Bearer <key>" https://club.example.com/read/expense.json   # or expense.csv
```

- **Nothing is open by default, and a key only reads.** It is shown once and kept only as a hash. Removing it works at once.
- **It gives all records of a kind**, whoever may see them in the app. So an owner decides here about access, just as with the rules. The log keeps who made the key and each time it was used.
- **People appear as names.** In CSV, a text that a spreadsheet would run as a formula gets a `'` in front. JSON has it as it is.

## Git, and building the container again

Set `GIT_REMOTE` to the HTTPS address of the repository and `GIT_TOKEN` to a token that may write to this one repository only.

- **Each time an owner shares a version, or goes back to one, it is committed** to `app/`: the rules, the page, the script and the checks. The message is what the AI says about the change.
- **Records, people and wishes never go to Git.** Who asked and who agreed is in the database, under the version number in the message.
- **Sharing does not wait for Git.** If Git is away, it is tried again every minute, and owners see that.

People get changes without a new container. Build one only for a new framework version, a new data source or security updates of the base image:

```sh
git pull && docker compose up -d --build
```

What the container does with `app/` when it starts:

| The database | What people get |
|---|---|
| is new | The app from Git. This is how you make a second installation, or start again after losing everything. |
| has data | What everyone had before. The container may be older than that, so it never overrules the database. |

Three things follow from this:

- **Do not change `app/` by hand.** An existing database ignores it and says so in the log, and the next share overwrites it. Say what you want as a wish.
- **Do not deploy on every commit.** Commits that only touch `app/` are already live.
- **Let only one installation write to a branch.** Leave `GIT_REMOTE` out of test installations.

To update the framework, merge it into the repository of the app. Apps only change `app/` and `sources/`, so there is nothing to clash with.

## Tests and releases

GitHub runs the tests and starts the container for each pull request and each change of the framework on `main`. Commits that only touch `app/` run and deploy nothing.

A tag makes a release, with an image that can be pulled and a list of what changed. This also works in the repository of an app, and the image then has the app in it:

```sh
git tag v1.2.0 && git push origin v1.2.0
gh attestation verify oci://ghcr.io/<owner>/<repository>:v1.2.0 --owner <owner>   # was it built there?
```

Dependabot proposes updates of the packages and of the base image every week.

## Monitoring

Set `METRICS_KEY` to a long random text. Then `/metrics` gives numbers in the format of Prometheus to whoever sends the header `Authorization: Bearer <key>`. Without the key it does not exist. There are no names, wishes or records in it. Two alerts worth having:

```
time() - as_you_wish_source_read_time_seconds > 3600        # a source has not been read for an hour
increase(as_you_wish_ai_calls_total{result="failed"}[15m]) > 2   # wishes are failing
```

`as_you_wish_git_failing` says that a shared version has not reached Git. If the database is gone, the whole app stops, so also watch whether `/metrics` answers.

`LOG=json` writes each line of the log as an object with `at`, `level` and `text`.

## The database

- **Nothing is answered before it is saved.** The process works on a copy in memory and commits each change to the database before anyone hears of it.
- **One container per database.** A second one waits until the first has stopped. In Kubernetes use one replica and the strategy `Recreate`, or an update never finishes.
- **If the connection is lost, the process stops** and has to be started again, as `--restart` does. It then loads everything fresh. Pages that are open wait and keep what people type.
- **The connection must be direct.** A pooler that shares connections between transactions does not work.
- **Do not change data in the database while the app runs.** It would not notice, and could overwrite it. Reading is fine, for example for reports: `SELECT data::json->>'title' FROM app_record WHERE kind='expense'`.
- **Tables are made and extended by the app itself**, and all begin with `app_`.
- **Microsoft SQL Server** works the same way, from version 2016 on, and so does Azure SQL Database. Create an empty database and a login that may create tables in it (`db_ddladmin`, `db_datareader` and `db_datawriter`). Write special characters in the password as in an address, such as `%40` for `@`. The connection is always encrypted and its certificate checked; `?trustServerCertificate=true` skips that check and is for tests only. Sign-in is with a user and password, not yet with Entra ID. Reports read it with `SELECT JSON_VALUE(data, '$.title') FROM app_record WHERE kind='expense'`.
- **Back up with the tools of the database**, such as `docker compose exec -T db pg_dump -U postgres -Fc postgres > club.dump`. Git has the app, but not the data.

## Limits

- All records must fit into the memory of the one process: about half a gigabyte for 200,000. Apps ask for a page of a long list at a time, with search, order and totals worked out by the server. The access rules are part of that question to the database in memory, and each record is checked by them once more before it goes out. With very long lists, changes by others can take up to a minute to show.
- Data of earlier versions of this framework, which kept it in an SQLite file, is not taken over.
- Sources are read on a schedule, so what people see can be as old as `minutes` says.
