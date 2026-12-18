# Mapping guide

## How it works

While mapping, the phone controls the LEDs over Bluetooth. For each view it makes every LED blink a short color code
that says which LED it is, and films it. From 10 or more views taken around the object, the mapper works out where the
camera was for each view and where each LED is in 3D. Everything runs on the phone; nothing is uploaded.

## Before you start

- **Fix the lights in place.** Anything that moves between views, like a branch or a string, ends up in the wrong spot.
- **Make the room dim** if you can. Bright rooms work too: the mapper turns the camera's exposure down while scanning.
  Avoid lights that flicker or change, such as a TV in view.
- **Set the LED spacing** under **LEDs → Segments** on the controller. It gives the map real-world size in meters and
  helps catch mistakes. Without it, the map is still correct, just in relative units.
- **Lower the brightness** if needed. In the camera image, LEDs should look like small colored dots, not white blobs.
  Set it under the sliders icon in the mapper → **LED brightness while mapping**.

## Taking views

- Keep the whole object in the picture and hold the phone still while the LEDs blink. Each view takes 3–5 seconds. A
  slow drift is fine, since the mapper follows the LEDs; it warns when the phone moved too much to follow them.
- **Walk around the object**, 20–40° between views. Turning on the spot doesn't help: the mapper needs views from
  different positions. Take some views from higher and lower too.
- Aim for **10–20 views**. Each LED needs to be seen in at least 3 views, from clearly different directions.
- The **bar under the shutter** shows how many LEDs have been seen 3 or more times (green) or twice (orange). Tap it for
  a map of where you've been and which LEDs still need views.
- **Auto** keeps capturing with a short pause between views, so you only have to move.
- Views are kept on the phone, so reloading the page doesn't lose a scan. **Clear all views**, under the coverage
  view's list of views, starts over.
- On a phone, the first capture switches the mapper to fullscreen and keeps it in portrait, so turning the phone
  doesn't rotate the page. The back gesture leaves fullscreen.
- For a tree against a wall or an object you can't walk around, cover as wide an angle as you can, and take views from
  close up and from further back.

## Solving and checking

Open **Map** and press **Solve 3D**. It takes a few seconds to a minute, depending on the number of views. Then check:

- **Colors:**
  - Green dots are located LEDs.
  - Orange ones weren't seen often enough and were placed between their neighbors on the wire.
  - Red ones are suspect: their position doesn't agree with the wire length to their neighbors.
  - Blue marks show where the camera was.
- **Tap an LED** to light it on the real object. That confirms the numbering lines up.
- **Sweep test** sends planes of light through the object in random directions. On a good map they look flat and move
  smoothly. If one part lights up at the wrong time, that part is in the wrong place.

If you're happy, press **Send to controller**, then **Finish**.

## When something goes wrong

**"Could not find two views with enough shared LEDs":** the views are too similar, or too far apart. Take views
from positions further apart (really walk, don't turn), but keep most LEDs visible in neighboring views.

**Many red or orange LEDs:** add views of the parts where they are. The coverage map under the shutter bar shows where
you haven't been. You can keep adding views and solve again; earlier views are kept.

**LEDs not detected at all:** check under the sliders icon that the brightness isn't too low. Then check that the room
isn't so bright that the LEDs are hard to see, and that nothing in view blinks on its own.

**The scale is wrong:** check the LED spacing in the controller's segments. Fairy-light strings sag between LEDs, so the
mapper treats the spacing as a maximum.

**Lost Bluetooth connection:** tap the status at the top of the mapper to reconnect. The controller turns Bluetooth off
after 10 minutes without a phone; press **Start mapping** on its page again.

## Saving and exporting

Under **…** in the **Map** tab:
- **Session → Save** keeps the raw views in a file, so you can solve them again later.
- **Export** gives CSV or JSON positions, or a WLED `ledmap.json` (a 2D projection for WLED's 2D effects).

The controller's **Map** page can also upload or download the map as CSV (`index,x,y,z`, in meters).
