# Family Board wall-screen app

A tiny Android app that shows `family-board.html` full screen, keeps the
screen on, and can replace the Cozyla's home screen so the board is what the
screen boots into.

- Built by `.github/workflows/wall-screen-apk.yml` on every change in this
  folder. The APK is attached to the **family-board-app** release:
  `https://github.com/ashleyjustq/MyPlanner/releases/download/family-board-app/FamilyBoard.apk`
- The board key is **not** in this repo or the APK. It is handed to the page
  once with `#k=<key>` (step 4), and the page keeps it in its own storage.

## Install (from the Mac, with adb already connected)

```bash
adb connect 192.168.4.34:5555
curl -L -o ~/Downloads/FamilyBoard.apk \
  https://github.com/ashleyjustq/MyPlanner/releases/download/family-board-app/FamilyBoard.apk
adb install -r ~/Downloads/FamilyBoard.apk
adb shell am start -n co.justq.familyboard/.MainActivity \
  -d "https://ashleyjustq.github.io/MyPlanner/family-board.html#k=YOUR_BOARD_KEY"
```

## Make it the home screen

```bash
adb shell cmd package set-home-activity co.justq.familyboard/.MainActivity
adb shell input keyevent KEYCODE_HOME
```

If the Cozyla software keeps taking the screen back, find its launcher and
switch it off (reversible):

```bash
adb shell cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.HOME
adb shell pm disable-user --user 0 <cozyla.launcher.package>
```

## Getting out

- On the screen: press and hold the **top-left corner for 3 seconds**. The
  menu has Reload, Android settings, Exit to the Cozyla app, Disconnect.
- From the Mac: `adb shell pm enable <cozyla.launcher.package>` then
  `adb shell cmd package set-home-activity <that package's home activity>`,
  or `adb uninstall co.justq.familyboard`.
