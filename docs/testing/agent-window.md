# Agent window

The agent button sits over every screen but Chat and opens the agent window, a small chat with the built-in agent ([ADR 0052](../adr/0052-circles-destination-and-floating-agent.md), [agent window spec](../agent-window-ux-study/spec.md)). On macOS with **Keep the agent button on the desktop** on, the button leaves the window for the desktop ([ADR 0058](../adr/0058-agent-button-outside-the-app-window.md)); the steps for that are under [On the desktop](#on-the-desktop).

## The button

These steps are for the in-window button: Windows, Linux, or macOS with **Settings → Chat → Keep the agent button on the desktop** off.

1. Open Circles, Inference, Services or Resources. The button is in the bottom right corner, with the built-in agent's mark. Hovering shows "Ask *name*" and ⌘J. Open Chat: the button is gone.
2. On a Circle channel, the composer's send button is clear of it.
3. Press the button: the agent window opens beside it. Press it again, or ⌘J, and it closes. ⌘J on Chat does nothing, and **File → Ask Your Agent** shows ⌘J.
4. Open a sheet, such as **Start or join a Circle → Start a Circle…**, or Settings from the rail. The sheet covers the button and the button takes no clicks.
5. Drag the button toward the left side. The four corners show as dashed slots, and a line marks the edge it will snap to. Let go: it snaps to that edge, 16 pixels in. A press that moves less than about 4 pixels opens the window instead.
6. Resize the window, then quit and reopen Boundary. The button is in the same place along the same edge.
7. Right-click the button. **Bottom right**, **Bottom left**, **Top right** and **Top left** move it there. Escape closes the menu and returns focus to the button.
8. Start a reply with the built-in agent in Chat, then open Circles before it finishes. The button shows a pulsing dot while the reply runs, then a solid dot once it ends. Open the window on another chat: the dot stays. Pick that chat in the window: the dot goes. A reply that finishes while you're on Chat, or while its chat is open in the window, leaves no dot, and replies from other agents don't count.
9. With **Reduce motion** on in macOS Accessibility settings, the running dot doesn't pulse.

## The window

The same in-window setup as the button steps above.

1. Open the window on Circles. It opens on the chat last open in it (in the window or the desktop panel), or the newest chat with the agent. The bar has the agent's mark and name, ⤢ and ×; under it are the chat list with each chat's project, **New chat**, and the line "Only you and *name* see this. It stays on this Mac." The composer reads "Ask *name* · only you see this", with no project chip, and has focus. The reply text, its cards, the files line, the hover actions and the composer sit in from the window's left and right edges, in line with the chat list and that line.
2. Send a message and let the reply stream. Open Chat on the same chat: the message and reply are there. Send one in Chat, go back to Circles and open the window: it's there too.
3. Start a long reply in the window and press ⤢ before it finishes. Chat opens on that chat and the reply keeps streaming there. A draft typed in the window is in Chat's composer.
4. Press Escape while a reply runs: the window closes, the reply keeps going (the button pulses) and focus is on the button. Reopen it: the chat, scroll position and draft are as you left them. The stop button stops a reply. With focus on the Circle screen behind, Escape leaves the window open.
5. Open a message's **More** menu in the window and press Escape: the menu closes and the window stays.
6. Pick another chat from the list, close the window and reopen it: it opens on the chat you picked. **New chat** starts a chat in the same project as the one that was open.
7. Drag the window's bottom right corner: it resizes between 384×520 and 480×720. Move the button to each corner and open the window: it opens toward the middle and stays on screen. Make the app window small and check it still fits.
8. Drag text from a Circle message onto the window's composer: it isn't dropped. Paste works.
9. Trigger an approval from the window (ask the agent to run a shell command with approvals on): it shows in the window. Ask for coding access to a folder: the window shows "This chat wants to work in a folder on your Mac" with **Answer in Chat**, which opens the chat in Chat with the full card above the composer. Answer it there and reopen the window: the line is gone.
10. Open a sheet with the window open: the sheet covers both and neither takes clicks.
11. With the button at bottom right, make the app window narrower than 720 pixels and open the window. It opens as a sheet against the content area's right side, 384 pixels wide, from under the title row to the bottom, with no resize corner. Widen the app window past 720 pixels: it goes back beside the button.
12. Narrow the app window below 420 pixels: the sheet fills the content area's width, and nothing scrolls sideways, including the reply's table and the composer.
13. Move the button to the top left and open the window in a narrow app window: the sheet comes from the left side. The traffic lights stay clear of the sheet's bar, and the title row still drags the window.

## On the desktop

macOS only. A build made for testing starts with **Settings → Chat → Keep the agent button on the desktop** on; a release build starts with it off. Check which you have before step 1.

### The switch and the window

1. In a test build, open **Settings → Chat**: **Keep the agent button on the desktop** is on. In a release build it is off. Turn it on if it isn't.
2. Close Boundary's window with the red button, then with ⌘W after reopening. Each time the window goes, the Dock icon stays, and a Dock click brings the window back on the screen it was on. Put the window in full screen and close it: it leaves full screen, then hides, and no black Space is left behind.
3. Start a long reply in Chat and close the window before it finishes. Open the panel: the reply keeps arriving. Click the Dock icon: Chat shows the full reply.
4. Turn the switch off. The button and panel go, the in-window button comes back on screens other than Chat, and closing the window now closes it as before.
5. Turn the switch on, hide the window, and quit with ⌘Q from the app menu while the panel is open. Boundary shows its quit screen and quits; the button and panel go first and don't come back over the quit screen.

### The button

6. The button sits at the bottom right of the main display, 16 pixels in, over whatever app is in front. Click into another app: that app stays in front, and hovering the button doesn't change that.
7. Put Safari or another app into full screen, and switch to another Space. The button shows on each.
8. Drag the button to the left edge and let go: it snaps there. Quit and reopen Boundary: it's in the same place.
9. With a second display, drag the button onto it, then unplug that display while Boundary runs. The button moves to the bottom right of the main display at once. Change the main display's resolution in System Settings: the button stays on screen.
10. Right-click the button: the four corners move it there, and **Hide button** hides it. **Window → Show Agent Button** brings it back, and so does **Settings → Chat → Show the agent button**.
11. Start a reply with the built-in agent and close the panel. The button's mark pulses while it runs, and a dot appears when it ends. Open the panel on the **Agent** tab: the dot goes. Open it on **Circles**: the dot stays.
12. Have someone post in a Circle. The button shows the unread count, with the @ mark when you're mentioned.

### The panel

13. Click the button. The panel opens toward the middle of the screen, 384 by 520 pixels or the size you last left it, with the agent's mark and name, **Agent** and **Circles**, ⤢ and ×. The cursor is in the message box.
14. On **Agent**: the line reads "Only you and *name* see this. It stays on this Mac." and the box reads "Ask *name* · only you see this". There is no project chip. The reply text, its cards, the files line, the hover actions and the message box sit in from the panel's left and right edges, in line with the **Chat** picker and that line.
15. The **Chat** picker lists your chats with the agent, newest first, each with its project. Pick another, then **New chat**: a new chat starts in the same project.
16. Send a message in the panel and open the same chat in Chat: it's there, and the reverse. Type a draft in the panel and press ⤢: Boundary's window comes forward on that chat with the draft in the box, and the panel closes.
17. Click into another app with the panel open: the panel stays. Escape, ×, the button and ⌘J (with Boundary in front) each close it. A running reply keeps running.
18. In the panel, click a link in one of the agent's replies: the link prompt opens in the panel, and **Open** opens your browser. Copy a reply from its **More** menu and paste it in another app. On **Circles**, start editing one of your messages and press Escape: the edit ends and the panel stays. Open a message's delete sheet and press Escape: the sheet closes and the panel stays.
19. Drag a file from Finder and some text from Safari onto the panel: the cursor shows no drop, and nothing lands. Paste text into the box: it works.
20. Ask the agent for something that needs a folder it can't reach. The panel shows "This chat wants to work in a folder on your Mac" with **Answer in Boundary's window**, which opens the chat in the window with the full card above the composer. An approval or a credential prompt shows in the panel itself.
21. On **Circles**: every Circle in name order, bold with counts. Pick one: its last channel opens, with the coloured edge on the box and "Everyone in *Circle* gets a copy". The **Conversation** picker lists channels and direct messages.
22. Open the same channel on the Circles screen and type in either box: the other shows the same draft. Picking a channel in the panel doesn't change which Circle the Circles screen shows.
23. With the panel focused on a channel, have someone post there: no notification, and the channel isn't counted unread. Click into another app and have them post again: a notification arrives.
24. With Circles failing to connect (turn Wi-Fi off before launch), the **Circles** tab shows the same line the Circles screen does.

### Shortcuts and hidden work

25. With Boundary in front, ⌘J opens and closes the panel from every screen, Chat included. In the panel, ⌘N does nothing.
26. In **Settings → Chat → Shortcut from any app**, it reads **None**. **Record shortcut**, then press ⌘J: it's refused with a line about other apps. Press ⇧A: it's refused too. Record ⌃⌥B: it shows ⌃⌥B. Switch to another app and press ⌃⌥B: the panel opens and closes. Record ⌘J, then ⇧A, again: each is refused with its line, the setting still shows ⌃⌥B, and ⌃⌥B still opens the panel from another app.
27. Record a shortcut another app holds, such as Spotlight's ⌘Space. macOS doesn't report that another app has it, so no line about another app appears. If the press reaches Boundary, the setting shows ⌘Space; if the other app takes the press, the setting still shows ⌃⌥B. Record ⌃⌥B again before going on. If a shortcut doesn't work after a relaunch, look for why (use the instance's name in place of `Boundary` for a build with another name):

```bash
grep -n "panel shortcut not held" ~/Library/Logs/Boundary/boundary-debug.log | tail -5
```

28. Turn the switch off: the shortcut stops working. Turn it on: it works again.
29. Open Circles with a running agent reply showing its pulsing marks, then close the window. In Activity Monitor's **Energy** tab, Boundary's impact drops to near idle within a few seconds, while the button's mark still pulses.

