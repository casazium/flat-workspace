# Load test

Simulated teams that use a whole copy of the app, to find how many busy people one server holds and what runs out first. The results and what they mean are in [decision 0206](../../docs/decisions/0206-what-one-server-holds.md).

Each team has five people, 30 pages and a database of 200 rows. A person opens the app as a browser does (their account, the workspace's rows, a page), and then, every 5 to 25 seconds, types a few words (45%), changes a cell (25%), opens another page (20%), searches (5%) or reloads the app (5%). That is busier than real people, who mostly read or are away: count them as people working at the same moment, not as people with an account. Chat, files and imports aren't in it. People rest after each thing is done, so a server that slows down also gets less to do: the limit it finds is where waiting starts, not where the server falls over.

Teams are added in steps. A step is **too much** when the slowest twentieth of anything takes longer than its limit (`LIMITS` in `src/numbers.ts`), more than one in a hundred of anything fails (one failure alone may be chance, and doesn't count), or a tenth of the people can't keep the app open. The run ends there.

## On your own computer

The stack runs as it does in staging, on a few processors of your computer. Make an env file as [deploy/staging](../../deploy/staging/README.md) says, outside the repository, with `SITE_ADDRESS=https://localhost`, `PUBLIC_URL=https://localhost:18443`, `HTTP_PORT=127.0.0.1:18080`, `HTTPS_PORT=127.0.0.1:18443` and new secrets. Then, from the repository's root:

```bash
LOAD_CPUS=0,1 docker compose -p fwload --env-file ../load.env -f deploy/staging/docker-compose.yml -f tools/load-test/docker-compose.yml up -d --build
```

Trust that copy's own certificate, for this only:

```bash
docker cp fwload-proxy-1:/data/caddy/pki/authorities/local/root.crt ../load-root.crt
```

Make the teams. The file holds their sign-ins, so keep it out of the repository too:

```bash
(umask 077; docker exec fwload-server-1 node tools/load-test/src/bin.ts make --site https://localhost:18443 --teams 50 > ../load-teams.json)
```

Run it:

```bash
NODE_EXTRA_CA_CERTS=../load-root.crt node tools/load-test/src/bin.ts run --site https://localhost:18443 --teams-file ../load-teams.json --sizes 10,20,30,40 --containers fwload-
```

Take the copy away, with its data:

```bash
docker compose -p fwload --env-file ../load.env -f deploy/staging/docker-compose.yml -f tools/load-test/docker-compose.yml down --volumes
```

The simulated people take processors too. If the run says that *this program* ran late, the times can't be trusted: use more `--threads`, or another computer.

## On a real server

Only on staging, never production, at a time its people have agreed to, and well below the limit found at home. `make` and `remove` run in the server's container, and refuse unless `--site` is that server's own `PUBLIC_URL`. They only touch workspaces and accounts that carry the load test's mark. Run `remove` afterwards: until then the made-up workspaces count in the server's totals and go into its backups.
