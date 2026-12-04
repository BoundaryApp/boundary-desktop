# Shared services: Twenty between two Macs

Two Macs, for [ADR 0048](../adr/0048-sharing-a-service-with-a-circle.md) and [ADR 0072](../adr/0072-sharing-connected-instances.md). Both are in one Circle. The provider is an admin there and has Twenty installed and running. The member doesn't need Twenty installed, but their stack has to let containers reach a listener on the Mac; without that, **Use in my agent** is disabled and says why. A third install in the Circle is needed for the step about people who join later.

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

1. On Twenty's page, **From your Circles** lists `<provider>’s Twenty` with **Online**, the Circle's name and "lets members look things up and make changes". The line says it adds its tools to every chat after a restart.
2. Tick **Use in my agent**. The row shows `crm-<slug>` and an access switch, and a restart bar appears. Restart the agent.
3. In a new chat, ask the agent to look up a company that exists in the provider's Twenty. The tool cards say `<provider>’s Twenty · <Circle> · uses your key`, and the answer has the provider's record. On the provider, the member's line counts the calls. Boundary log on the member: `shared service call` with status 200; on the provider: `shared service request`.
4. Ask the agent to create a company with a name nobody else will use, such as `Two-Mac check <date>`. In the provider's Twenty, the new record's creator is `<member> · <Circle>`.
5. Set the member's access switch to read. Ask for another change: the agent says it can't make changes. Set it back to read-write.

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
2. On the member's Mac, leave the Circle. On the provider, the member's keys are gone from Twenty and the member is gone from the line. Rejoin and share again.
3. Quit Boundary on the provider. From a second admin's Mac, remove the member. Open Boundary on the provider: once the Circle has caught up, the member's keys are gone from Twenty and the line no longer lists them.
4. Quit Twenty on the provider (stop its containers), then remove the member. Their calls are refused at once. Boundary log: `shared service revoke deferred`; the keys are still in Twenty. Start Twenty and restart Boundary: the log says `shared service revoke retried` and the keys are gone.

## People who join later

1. With the workspace shared, have the third install join the Circle. **From your Circles** lists the workspace, but a look-up fails with "You haven’t been given access to this." On the provider, **Change…** lists the new person at **No access**. Give them **Look things up**, and their look-up works.

## Sharing a hosted workspace

Run these on the provider with the hosted workspace connected.

1. Connect the hosted workspace with only a read-write key and open **Share with a Circle…** on its row. The sheet says to add a read-only key first, and **Share** is disabled. Press **Add a read-only key…**: the connect sheet opens with the address and name filled in and read-only, asking for each key to keep. Enter both keys.
2. Share it with the Circle at **Make changes**. The sheet says changes appear in Twenty under your key, not the members' names. The line for the Circle says "Changes appear under your key". No new keys appear in that Twenty.
3. On the member's Mac the workspace is listed as `<provider>’s Twenty (<slug>)`. Use it and restart the agent. The row says changes appear in Twenty under the provider's key, and tool cards say `uses <provider>’s key`.
4. Have the member's agent create a record. Its creator in the hosted Twenty is the provider's key, not the member.
5. On the provider, press **Disconnect** on the hosted workspace. It says the workspace is shared with the Circle and to stop sharing it there first. Stop sharing, then disconnect works.
6. On the member's Mac, the workspace used from the Circle is listed only under **From your Circles**, with no share link.

## Nothing secret in the logs

After the sections above, on both Macs, check that no API key and no tool argument reached a log. Twenty's keys start with `eyJ`, and the record name from step 4 of the member's section is a tool argument. Both commands should print nothing. A hit for `eyJ` can be another service's token; read the line before counting it as a failure.

```bash
grep -c eyJ ~/Library/Logs/Boundary/*.log | grep -v ':0$'
```

```bash
grep -l "Two-Mac check" ~/Library/Logs/Boundary/*.log
```

Change `Two-Mac check` to the name you used. Open the renderer's devtools console on both Macs too and confirm no key appears in it.

## Known gaps

Replacing a shared hosted workspace's keys reaches the provider's gateway only on the next sharing change or Circles start, so calls use the old keys until then. Disconnect is blocked only on Twenty's page; moving the stack or uninstalling Twenty still removes a shared workspace, and members' calls then fail saying the service isn't running.
