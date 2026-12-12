# Shared services between two Macs

Two Macs, for [ADR 0048](../adr/0048-sharing-a-service-with-a-circle.md), [ADR 0072](../adr/0072-sharing-connected-instances.md) and [ADR 0076](../adr/0076-any-shareable-add-on.md). The sections up to **Works while I'm offline** share Twenty; [Actual budgets and Todo lists](#actual-budgets-and-todo-lists) covers the other add-ons. Both are in one Circle. The provider is an admin there and has Twenty installed and running. The member doesn't need Twenty installed, but their stack has to let containers reach a listener on the Mac; without that, **Use in my agent** is disabled and says why. A third install in the Circle is needed for the step about people who join later.

For the hosted part, the provider also connects a hosted Twenty workspace (one that isn't on this Mac) with both a read-only and a read-write key, and the member needs a sign-in to that workspace, or the provider checks records for them.

Logs are in `~/Library/Logs/Boundary/`. Shared-service lines in `boundary-debug.log` start with `shared service`, and gateway refusals are `service.refused` in `circles-diagnostics.log`. To follow them while you work:

```bash
tail -f ~/Library/Logs/Boundary/boundary-debug.log | grep --line-buffered "shared service"
```

```bash
tail -f ~/Library/Logs/Boundary/circles-diagnostics.log | grep --line-buffered service.refused
```

## Sharing the local Twenty

Run these on the provider, on Twenty's page under **On this Mac**.

1. Press **Share with a Circle…** and pick the Circle. The sheet explains that members reach this Mac's Twenty through you and that each change carries the member's name. Set **Members may** to **Make changes**, give the member **Make changes** under **Each member**, and press **Share**.
2. The page has a line for the Circle with **Changes allowed**, the member at their level with 0 calls today, **Change…** and **Stop sharing**. In Twenty, under Settings, then the API section, there are two new keys named `<member> · <Circle>`. Boundary log: `shared service granted`.

## Using it from the member's Mac

1. On Twenty's page, **From your Circles** lists `<provider>’s Twenty` with **Online**, the Circle's name and "lets members look things up and make changes". The line says it adds its tools to every chat.
2. Tick **Use in my agent**. The row shows `crm-<slug>` and an access switch. No restart bar appears: the stack reloads the agent. Boundary log: `shared service used` with `trust: untrusted`.
3. In a new chat, ask the agent to look up a company that exists in the provider's Twenty. The tool cards say `<provider>’s Twenty · <Circle> · uses your key`, and the answer has the provider's record. On the provider, the member's line counts the calls. Boundary log on the member: `shared service call` with status 200; on the provider: `shared service request`.
4. Ask the agent to create a company with a name nobody else will use, such as `Two-Mac check <date>`. The agent asks for approval first, because the provider isn't marked **Trusted**. Approve it. In the provider's Twenty, the new record's creator is `<member> · <Circle>`.
5. In the Circle, mark the provider **Trusted**. Boundary log: `shared service trust changed`. Ask for another change: it goes through without asking. Take **Trusted** off again.
6. Set the member's access switch to read. Ask for another change: the agent says it can't make changes. Set it back to read-write. Boundary log: `shared service access changed`.

## Narrowing and taking access back

Run each on the provider, then try a look-up and a change from the member's chat.

1. Press **Change…** and give the member **Look things up**. Look-ups work. A change fails with "`<provider>`’s Twenty: You can look things up here but not make changes." In Twenty, the member's read-write key is gone and the read-only one stays.
2. Give the member **No access** and save. Both calls fail with "You haven’t been given access to this." Both keys are gone from Twenty. Give them **Make changes** again.
3. Press **Stop sharing**. The member's row leaves **From your Circles** within a few seconds, and a call already registered fails saying the person isn't sharing it. Both keys are gone from Twenty. Share again for the next sections.

## Offline

1. Quit Boundary on the provider. Once the member's row says **Offline**, its line says calls report the provider's Mac as offline until it's back. Ask for a look-up: the agent says the provider's Mac is offline or not connected and to try again once they're online. Boundary log on the member: `shared service unreachable`.
2. Open Boundary on the provider. Once the row is **Online**, a look-up works with no restart on the member's side.

## Removal and leaving

1. With the member using the workspace, the provider removes them from the Circle in the Circle tab. Their calls are refused, both keys are gone from Twenty, and the provider's line for the Circle no longer lists them. Boundary log on the provider: `shared service members removed`. Invite them back and share with them again.
2. On the member's Mac, with the workspace in use, leave the Circle. On the provider, the member's keys are gone from Twenty and the member is gone from the line. On the member, Twenty's page no longer lists the workspace under **From your Circles**, `crm-<slug>` is gone from the agent's tools, and the Boundary log has `shared service circle gone` with that slug. Rejoin, share again and use it again.
3. Quit Boundary on the provider. From a second admin's Mac, remove the member. Open Boundary on the provider: once the Circle has caught up, the member's keys are gone from Twenty and the line no longer lists them.
4. Quit Twenty on the provider (stop its containers), then remove the member. Their calls are refused at once. Boundary log: `shared service revoke deferred`; the keys are still in Twenty. Start Twenty and restart Boundary: the log says `shared service revoke retried` and the keys are gone.

## People who join later

1. With the workspace shared, have the third install join the Circle. **From your Circles** lists the workspace, but a look-up fails with "You haven’t been given access to this." On the provider, **Change…** lists the new person at **No access**. Give them **Look things up**, and their look-up works.

## Sharing a hosted workspace

Run these on the provider with the hosted workspace connected.

1. Connect the hosted workspace with only a read-write key and open **Share with a Circle…** on its row. The sheet says to add a read-only key first, and **Share** is disabled. Press **Add a read-only key…**: the connect sheet opens with the address and name filled in and read-only, asking for each key to keep. Enter both keys.
1. Connect the hosted workspace again with only its read-write key. On its row, press **Make a read-only key…** and sign in as the workspace's owner with a wrong password: the sheet says Twenty refused the sign-in, keeps the email and empties the password. Sign in with the right password. The sheet closes, the row says "read-only and read-write keys", and the hosted Twenty lists `Boundary read-only key (crm-<slug>)` under Settings, then APIs & Webhooks. **Share with a Circle…** now has **Share** enabled. The share sheet's read-key warning offers the same sheet with **Make one with the owner's sign-in…**.
2. Share it with the Circle at **Make changes**. The sheet says changes appear in Twenty under your key, not the members' names. The line for the Circle says "Changes appear under your key". No new keys appear in that Twenty.
3. On the member's Mac the workspace is listed as `<provider>’s Twenty (<slug>)`. Use it. The row says changes appear in Twenty under the provider's key, and tool cards say `uses <provider>’s key`.
4. Have the member's agent create a record. Its creator in the hosted Twenty is the provider's key, not the member.
5. On the provider, press **Disconnect** on the hosted workspace. It says the workspace is shared with the Circle and to stop sharing it there first. Stop sharing, then disconnect works.
6. On the member's Mac, the workspace used from the Circle is listed only under **From your Circles**, with no share link.

## Member keys for a hosted workspace

Run these on the provider, with the agent stack on this Mac and the hosted workspace from the section above still shared on its own keys. You need an owner of that workspace who signs in with an email and password (not Google, Microsoft or SSO). To follow the key and sign-in lines while you work:

```bash
tail -f ~/Library/Logs/Boundary/boundary-debug.log | grep --line-buffered -E "shared service|hosted owner sign-in"
```

1. Open **Change…** on the hosted workspace's line for the Circle. The sheet asks "Can you sign in to this workspace as an owner with an email and password?", set to **No**. Choose **Yes**: email and password fields appear, the lede says each member gets a key of their own, and **Share** stays disabled until both are filled in.
2. Enter the owner's email with a wrong password and press **Save**. The sheet says "Twenty refused the owner’s sign-in." and stays open, and nothing changes on the line. An account that isn't an owner gets "That account can’t manage roles or API keys in this workspace."
3. Enter the right password and save. The line says "Each member has their own key" instead of "Changes appear under your key", and the log has `hosted owner sign-in saved` and `shared service moved to member keys` with the number of members. In the hosted Twenty, **Settings → APIs & Webhooks** lists a key named `<member> · <Circle>` for a member who may look things up, and two for one who may make changes.
4. On the member's Mac, have the agent create a record in the shared workspace. Its creator in the hosted Twenty is `<member> · <Circle>`, not the provider's key.
5. On the provider, set that member to **No access** and save. Their keys leave the API keys list, and the member's next call is refused.
6. Change the owner's password in the hosted Twenty, then give the member access again. The sheet fails with "Twenty refused the owner’s sign-in." Set them back to **No access**: the save goes through, the member's calls are refused, and the line says Twenty refused the owner's sign-in with a **Sign in again** link. The log has `shared service revoke deferred` with `login_refused`. The member's key is still in the API keys list.
7. Press **Sign in again** and enter the new password. A wrong one shows the same sentence as step 2. With the right one the sheet closes, the link goes, the key leaves the API keys list and the log has `shared service revoke retried`.
8. Stop sharing the workspace in every Circle it's shared in. The log has `hosted owner sign-in removed` with `"why":"unshared"`. Share it again: the sheet asks for the sign-in again.
9. With the stack on another computer (**Settings → Assistant → Stack location**, **Another computer**), open the share sheet for a hosted workspace that has no kept sign-in. It doesn't ask for one, and the workspace is shared on its own keys.

## Works while I'm offline

Run these after the member-keys section, with that workspace still shared on member keys and the member using it in their agent. The option appears only when Twenty's add-on manifest allows handing keys out (`share.handout`, true since stack v0.3.19) and the workspace's URL is a public `https` one. On both Macs, follow the hand-out lines while you work:

```bash
tail -f ~/Library/Logs/Boundary/boundary-debug.log | grep --line-buffered -E "shared service (handed out|hand-out|withdrawal|keys|registered|signal)"
```

1. On the provider, open **Change…** on the hosted workspace's line. Each member with access has a **Works while I’m offline** checkbox, and the member list says a removed member keeps access until this Mac next opens Circles. Turn it on for the member and save. The provider's log has `shared service handed out`, then `shared service hand-out answered` once the member's Mac has it. The member's log has `shared service keys received` with `"used":true` and `shared service registered directly`.
2. On the member's Mac, the **From your Circles** row says it works while the provider's Mac is off. The stack now registers the workspace at its own URL; this prints it, and it should be the hosted workspace's `https` URL, not `host.docker.internal`:

   ```bash
   cd ~/Library/Application\ Support/Boundary/assistant-stack && ./scripts/addon.sh instances twenty --json | grep '"endpoint":true'
   ```

3. Quit Boundary on the provider's Mac. On the member's Mac, have the agent look records up in the shared workspace. They come back; the call no longer says the provider is offline.
4. Quit Boundary on the member's Mac and open it again while the provider's Mac stays off. The member's log has no `shared service registered at its listener` line, and step 3 still works.
5. Open Boundary on the provider's Mac. With the member online, set the member to **No access** and save. The provider's log has `shared service revoked`, then `shared service withdrawal answered`. The member's log has `shared service keys withdrawn` and `shared service registered at its listener` with `"why":"withdrawn"`. The member's next call is refused, and their key leaves the hosted Twenty's API keys list.
6. Give the member access again with **Works while I’m offline** on, and wait for `shared service hand-out answered`. Quit Boundary on the member's Mac, then set the member to **No access** on the provider. The provider's log has `shared service revoked` but no answer yet. Open Boundary on the member's Mac: its log has `shared service registered at its listener` with `"why":"refused"` (Twenty refused the revoked key at launch) or `"why":"withdrawn"` (the withdrawal arrived first), and the member's next call is refused.
7. Turn **Works while I’m offline** off for a member who still has access. The member's log has `shared service registered at its listener` with `"why":"withdrawn"`, their calls go through the provider's Mac again, and their old key leaves the API keys list while a new one appears.

## Actual budgets and Todo lists

Both Macs run agent stack v0.3.21 or later. The provider runs Actual Budget on this Mac with one budget connected, set to **Make changes** on Actual's page, and runs Todo lists on this Mac. The `shared-services-addons` test package runs these steps; run `shared-services-phase7` after it to check Twenty's sharing didn't change. Listener lines in the provider's `boundary-debug.log` start with `listener`:

```bash
tail -f ~/Library/Logs/Boundary/boundary-debug.log | grep --line-buffered -e "shared service" -e listener
```

1. On the provider, on Actual's page, the budget's row has **Share with a Circle…**. Share it with **Look things up**. The sheet says members' changes appear under your key. The provider's log has `listeners on` the first time, then `shared service granted`.
2. On the member, Actual's page lists the budget under **From your Circles** only, not under **Connected budgets**. Turn **Use in my agent** on. The row shows `budget-<slug>`; the agent can look the budget up, and a change is refused.
3. On the provider, change the share to **Make changes** and give the member **Make changes**. If the budget were set to **Look things up** on Actual's page, the sheet would say your own agent can change it through its terminal. The log has `listener share rw set` when the budget wasn't served read-write yet. On the member, set the row to **Make changes**; the agent adds a transaction, and it appears in the provider's Actual under the provider's login.
4. On the provider, set the budget to **Look things up** on Actual's page. The log has `listener readied after access change`. The member's agent can still add a transaction.
5. On the provider, on Todo lists' page, share **On this Mac** with **Make changes**. The sheet says each change carries the member's name. On the member, turn **Use in my agent** on under **From your Circles**; the row shows `todos-<slug>`. The agent adds a task, and the provider's Todo lists shows it under a name for the member and the Circle.

   If the provider also has a list store on another Vikunja server, share it from its row on Todo lists' page. The sheet asks for the owner's username and password with no way to skip them, and **Share** stays off until both are filled. A wrong password shows Vikunja's refusal and shares nothing. With the right one, the provider's log has `hosted owner sign-in saved`, then `shared service granted`, and the member's agent adds a task under a key named for them.

6. On both Macs, open the Circle's details. Its **Shared** section lists the budget and Todo lists beside any Twenty. On the provider, clicking the budget opens Actual's page at its shared line; on the member, clicking Todo lists opens Todo lists' page at its row under **From your Circles**.
7. Stop using both on the member, then stop sharing both on the provider. The provider's log has `listeners off` once no budget is shared.

On a member stack older than v0.3.21, **Use in my agent** on a shared budget says "Using a shared budget needs a newer agent stack." and stays off. The member's stack lists no new instance (`scripts/addon.sh instances actual --json` from the stack folder), and no listener is left open: `lsof -iTCP -sTCP:LISTEN -P | grep Boundary` shows no port beyond those it had before.

## Nothing secret in the logs

After the sections above, on both Macs, check that no API key and no tool argument reached a log. Twenty's keys start with `eyJ`, and the record name from step 4 of the member's section is a tool argument. Both commands should print nothing. A hit for `eyJ` can be another service's token; read the line before counting it as a failure.

```bash
grep -c eyJ ~/Library/Logs/Boundary/*.log | grep -v ':0$'
```

```bash
grep -l "Two-Mac check" ~/Library/Logs/Boundary/*.log
```

Change `Two-Mac check` to the name you used. After the member-keys section, check the owner's password and email reached no log either; both commands should print nothing:

```bash
grep -l "the owner's password" ~/Library/Logs/Boundary/*.log
```

```bash
grep -l "the owner's email" ~/Library/Logs/Boundary/*.log
```

Put the real password and email in place of the quoted text. Open the renderer's devtools console on both Macs too and confirm no key appears in it.

## Known gaps

Replacing a shared hosted workspace's keys reaches the provider's gateway only on the next sharing change or Circles start, so calls use the old keys until then. Disconnect is blocked only on Twenty's page; moving the stack or uninstalling Twenty still removes a shared workspace, and members' calls then fail saying the service isn't running.
