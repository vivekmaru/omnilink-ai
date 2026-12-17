# Large library check on Android

Use a lower-memory phone, Chrome, a hardware keyboard, USB debugging and [Android platform tools](https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/docs/user/adb.1.md). Record the commit, phone model, RAM, OS, Chrome version and viewport. Keep the phone in portrait.

## Run a disposable library

From the repository root with dependencies installed, run the following.

```sh
npm run build
node scripts/phone-library.mjs 750
```

The launcher runs the production build on a free IPv4 loopback port. Its temporary SQLite database contains 1,000 synthetic bookmarks, every fourth archived and every fifth starred. Each has saved article text. The larger run uses 10,000 bookmarks. The server receives only local runtime settings and an empty feed list.

1. With one phone attached, run the printed `adb reverse --no-rebind` command in another terminal. If the mapping already exists, restart the launcher for a new port.
2. Wait for the server URL and indexing completion message. Open that exact `http://127.0.0.1:PORT` URL in a fresh Chrome private tab on the phone. Use [remote inspection](https://developer.chrome.com/docs/devtools/remote-debugging/local-server) on the computer.
3. After the checks below, close the private session, remove the mapping you created with the printed `adb reverse --remove` command and press Ctrl+C in the launcher to delete the temporary directory. Repeat with `node scripts/phone-library.mjs 7500`.

## Measure both layouts

Record a [DevTools Performance trace with Memory enabled](https://developer.chrome.com/docs/devtools/memory-problems) and screenshots. Use the input event and first frame showing the requested change as the timing endpoints. Record the maximum JS heap for each layout. For device RAM, sample the isolated tab renderer's [Android proportional set size](https://developer.android.com/tools/dumpsys#meminfo) with `adb shell dumpsys meminfo PID` once a second and report the largest sample and PID. If the renderer cannot be identified, mark device memory unverified.

| Action | Record |
| --- | --- |
| In Grid, press `/`, paste `Final bookmark`, press Escape to clear, then Escape again to leave search. | Time to one result and time to restore all active titles. |
| Use Chrome **Find in page** for `Final bookmark` on the unfiltered library. Close Find. | The oldest title is visible. Note its vertical position in the screenshot. |
| Use Tab or Shift+Tab to focus the title, then Enter. Choose **Back to links**. | Visible keyboard focus, time to “Synthetic reader text for entry 1.”, time to restored library and title displacement in pixels. |
| Press `2` for List, repeat the checks, then press `1` for Grid. | Time to switch each way. Record any blank views, reloads or lost position. |

Run three fresh sessions per size and report medians, largest memory samples and any failed checks. Alternate the starting layout and label the first article open separately from cached opens.

## Desktop rehearsal

One headless Chromium 159 run per size at 390 × 844 on `f9907ed` used Grid first, then List in the same session. Timings in milliseconds ran from the input event to two animation frames after the expected content appeared. Heap samples were taken every 200 ms. Background indexing was active. The List open reused the saved article from Grid.

| Active | View | Filter | Clear | Open | Back | Highest sampled JS heap |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 750 | Grid | 26 | 48 | 356 | 160 | 15 MiB |
| 750 | List | 42 | 97 | 60 | 95 | 21 MiB |
| 7,500 | Grid | 63 | 316 | 444 | 527 | 92 MiB |
| 7,500 | List | 127 | 700 | 215 | 699 | 207 MiB |

All four cases matched the final title with `window.find`, reached it via Shift+Tab from the adjacent action and opened it with Enter. Its top edge moved 0 px after Back. Physical phone timings, renderer memory and native Find remain unverified.
