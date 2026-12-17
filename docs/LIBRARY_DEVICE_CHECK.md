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

All four cases matched the final title with `window.find`, reached it via Shift+Tab from the adjacent action and opened it with Enter. Its top edge moved 0 px after Back.

## Motorola comparison

On 18 December 2026 the same Moto G54 5G (7.4 GiB available to Android, Android 15, Chrome 159.0.8154.58, 432 × 808 CSS pixels) ran production builds before (`8bc420d`) and after (`bdb5a97`) the List change. List keeps each title searchable, groups 32 rows for deferred layout and shares icon shapes across buttons.

| Active | Layout | Filter (ms) | Clear (ms) | Back (ms) | Switch to other layout (ms) | Max JS heap (MiB) | Max renderer PSS (MiB) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 750 | Grid | 73 → 81 | 204 → 216 | 206 → 181 | 300 → 172 | 14 → 26 | 198 → 202 |
| 750 | List | 88 → 83 | 356 → 176 | 333 → 154 | 240 → 168 | 22 → 16 | 196 → 159 |
| 7,500 | Grid | 239 → 247 | 1,022 → 1,033 | 982 → 989 | 2,425 → 1,140 | 169 → 149 | 1,535 → 1,653 |
| 7,500 | List | 306 → 187 | 2,546 → 804 | 2,571 → 1,000 | 1,112 → 1,086 | 168 → 121 | 2,422 → 1,838 |

Each size and build used three fresh Chrome sessions, testing Grid first, List first, then Grid first. Timings are medians from just before sending input over USB through two animation frames after the expected content appeared. The switch into List is in the Grid row. Samples taken every 200 ms for JS and every second for Android PSS include memory retained across layout switches. These are sampled maxima, with no continuous trace.

At 7,500 bookmarks, List contained 120,526 document elements, down from 195,292. The single first article open in List took 885 → 836 ms. Reopening the same article after Grid took 579 and 508 ms before, then 459 and 479 ms after. At 750 bookmarks the first List open took 907 → 925 ms. Reopens took 103 and 94 ms before, then 104 and 80 ms after.

All 24 timed cases found the final bookmark with `window.find`, focused it with Shift+Tab and opened it with Enter. Its top edge moved 0 px after Back. In four separate checks on the updated build, Chrome’s native Find in page brought the last title into view in both layouts at both sizes. It stayed visible when Find closed.
