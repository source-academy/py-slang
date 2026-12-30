# Working on EV3 support

How to run Python on a LEGO Mindstorms EV3 during development. To set up a robot for use in a course, see the
[EV3 guide](https://source-academy.github.io/ev3-source/).

## What's involved

Running Python code on a physical EV3 brick goes through several layers. The pipeline is:

1. **The frontend**: where you write and run code. It loads py-slang's EV3 evaluator (`ev3-remote-runner.js`, the
   evaluator with the `ev3` capability in the language directory) in a Web Worker and sends it the program over
   Conductor.
2. **py-slang**: parses the program and compiles it to PVML bytecode (`src/engines/ev3`).
3. **pynter** — a Python-specific fork of `sinter`, the native VM that runs on the
   EV3 itself and implements the device's motor/sensor functions
   (`ev3_motorA`, `ev3_colorSensorGetColor`, etc.) as VM-internal calls.
4. **sling** — the on-device client that receives the compiled binary over MQTT and
   hands it to pynter for execution.

## Prerequisites

- SSH access to the EV3 brick (username/password or key, depending on your image).
- A local MQTT broker (Mosquitto) running and reachable from both your machine and
  the EV3.
- TLS certificates (CA + server cert/key) generated and present on both the broker
  machine and trusted by the EV3's client.
- The `sling` client script configured on the EV3 with the correct broker address.

## Basic workflow

1. Power on the EV3 and confirm it's connected to the same network/hotspot as your
   development machine. Use a hotspot for the most consistent connection results.
2. Start (or confirm) your local Mosquitto broker is running.
3. On the EV3, run the `sling` client, pointed at your broker's address.
4. In the frontend, open the EV3/remoteExecution tab, connect to your device, and
   run your code. The language must be Python §3, with the EV3 evaluator.
5. Output and results should appear in the frontend; motor/sensor calls should
   physically affect the robot.

---

# Connecting to the EV3

## 1. SSH into the device

```
ssh <user>@<ev3-ip>
```

Find the EV3's IP address from its own display/menu, or from your router's/hotspot's
connected-devices list.

## 2. Generate TLS certificates

Certificates need regenerating whenever the EV3's IP address changes (e.g. after
reconnecting to a different network, or after a DHCP lease renewal assigns a new
address) — the server certificate is issued for a specific IP, and a mismatch will
cause TLS handshake failures.

On the EV3 (or wherever you're generating them):

```
cd /tmp
rm -f ca.key ca.crt ca.srl server.key server.csr server.crt

# Generate the CA
openssl genrsa -out ca.key 2048
openssl req -new -x509 -days 365 -key ca.key -out ca.crt -subj "/CN=mqtt-ca"

# Generate a server cert signed by that CA — CN must match the broker's current IP
openssl genrsa -out server.key 2048
openssl req -new -key server.key -out server.csr -subj "/CN=<broker-ip>"
openssl x509 -req -days 365 -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out server.crt

# Sanity check
openssl verify -CAfile ca.crt server.crt
```

## 3. Copy the CA certificate to your development machine

```
scp <user>@<ev3-ip>:/tmp/ca.crt "C:\path\to\your\mqtt\config\"
```

Your Mosquitto broker also needs `server.crt`/`server.key` in whatever location its
config file points to — make sure those are in place too, not just the CA.

## 4. Configure and start Mosquitto

Check `mosquitto.conf` for your `listener`/`certfile`/`keyfile` lines, and confirm the
port and protocol (plain MQTT vs. MQTTS/TLS) match what your `sling` client on the
EV3 is configured to use — a mismatch here produces the OpenSSL "wrong version
number" error (see FAQ).

Start or restart the broker after any config/cert change — new certs don't take
effect on an already-running broker:

```
net stop mosquitto
net start mosquitto
```

## 5. Point `sling` at your broker and run it

Edit `sling`'s configuration (broker host/IP, port, cert paths) to match your current
setup, then run it on the EV3. Watch its output — a clean connection should show it
waiting for incoming programs; anything else is worth resolving before moving to the
frontend.

## 6. Connect from the frontend

Open the remoteExecution tab, select your device, and connect. If everything above
is in order, you should be able to run code immediately.

---

# Common FAQ regarding the EV3

### My hotspot/network's IP address changed and now nothing connects. What do I do?

This is the most common source of "everything stopped working." Any time the IP
address of your development machine (running the broker) or the EV3 changes:

1. Regenerate the server certificate with the new broker IP as its CN
   (§2 above).
2. Copy the new `ca.crt` to wherever it needs to be.
3. Update `sling`'s config on the EV3 with the new broker address.
4. Restart Mosquitto.

If you're using a phone hotspot, note that you generally can't force it to reissue
the *same* IP it gave you before — plan to regenerate certs each time rather than
chasing the old address. If you're using Windows' built-in Mobile Hotspot feature
instead, its address is more often stable and can usually be restored by toggling the
feature off and on.

### I get `exec sinter host: No such file or directory` on the EV3. What does this mean?

Something on the EV3 (`sling`, or a script it calls) tried to launch the pynter/sinter
binary and couldn't find it at the path it expected. Check:
- Whether the binary actually exists at that path (`ls -la <path>`).
- Whether the launcher script's path matches where the binary was actually built or
  installed.
- Whether it's executable (`chmod +x <path>` if not).

Note: this exact error can also be a **symptom**, not just a cause — if the EV3-side
process crashes for an unrelated reason and the launcher can't relaunch it cleanly,
you may see this message even though the binary itself is fine. If it clears up after
restarting the whole `sling`/pynter process on the device, that's what happened.

### Mosquitto logs show `OpenSSL Error ... wrong version number`. What's wrong?

This means a client sent plain (unencrypted) MQTT bytes to a listener that expects a
TLS handshake, or vice versa. It's a protocol mismatch, not a certificate content
problem (bad certs produce a different, later-stage error). Check:
- Which port/protocol your `sling` client is actually configured to use
  (`mqtt://` vs `mqtts://`, and the port number).
- Whether Mosquitto's `listener` block for that same port has `certfile`/`keyfile`
  set (meaning it expects TLS) or not (meaning it expects plain MQTT).
They need to agree.

### I get `Only one usage of each socket address is normally permitted` (Windows). What now?

This means something is already bound to the port you're trying to use — usually a
previous broker/process that didn't shut down cleanly. Find and stop it:

```
netstat -ano | findstr :<PORT>
taskkill /PID <pid> /F
```

Then retry starting whatever you were starting.

### I get `Uncaught Error: client disconnecting` when trying to run code from the frontend.

This means the MQTT client was already in the process of disconnecting when the
frontend tried to publish the compiled program to it — usually because the *previous*
run's session ended abnormally (e.g. the EV3-side process crashed, or a `sinter`/
`pynter` fault killed the on-device session) without the frontend's client being
properly torn down and reconnected. A full page refresh (which rebuilds the entire
worker/`Conduit`/MQTT-client stack from scratch) reliably clears this. If you're
hitting it repeatedly, it may point to the EV3-side session not being reliably
recovered after a fault — worth checking `sling`'s own logs/state at that point
rather than just refreshing every time.

### My code compiles fine but calling an `ev3_*` function fails. What's going on?

If you see something like `Primitive function ev3_motorA not implemented`, the
compiler doesn't currently know that name is a device function. This usually means
whichever evaluator/engine compiled your code wasn't given the EV3 internal-function
table — check that the compile call includes the `internalFunctions` map built from
the EV3 function list, and that the correct stdlib group was included during name
resolution.

### How do I test code without going through the whole board/frontend/MQTT loop?

Run it on a native `pynter` runner, which is much faster to iterate with:

```
yarn build:repl
yarn repl program.py --engine pynter --pynter <path to runner> -v 3
```

This skips the frontend, the worker, MQTT and the physical brick.

### Do I need the physical EV3 connected to test compiler/language behavior?

No — for anything that doesn't call `ev3_*` functions and doesn't need real
motors/sensors, the native runner (above) is sufficient and much faster to iterate
with. Save the full board/frontend/MQTT loop for testing things that actually need
the hardware.