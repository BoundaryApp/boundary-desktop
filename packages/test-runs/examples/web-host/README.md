# Web host example

A web page with a counter, tested by one package: the tester gets ready, the page adds two, the run checks the counter reads 2, and the person confirms they see it. `host.ts` holds the host's vocabulary, policy, driver part and package; the other files run it.

From this folder, in three terminals:

```bash
bun relay.ts
```

```bash
bun --port 5391 ./index.html
```

Open http://localhost:5391 and copy the peer id the page shows. Then:

```bash
bun conductor.ts <peer id>
```

The page shows a start card, then a ready card, then the question. When the run ends, the conductor prints each step's status and writes `report.json` and `ctrf-report.json` to this folder. The run's cleanup puts the counter back to 0.

The room token is fixed in `host.ts`. A real host gives each run its own room and token.
