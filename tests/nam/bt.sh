P=com.lobotone.app
adb root; sleep 3; adb wait-for-device
adb install -r -g $(find android/app/build/outputs/apk -name '*debug.apk' | head -1)
adb shell cmd bluetooth_manager enable; sleep 6; adb shell cmd bluetooth_manager wait-for-state:STATE_ON
echo '<?xml version="1.0" encoding="utf-8" standalone="yes" ?><map><string name="bts">[{&quot;a&quot;:&quot;C4:11:22:33:44:55&quot;,&quot;n&quot;:&quot;Pedal&quot;},{&quot;a&quot;:&quot;C4:11:22:33:44:66&quot;,&quot;n&quot;:&quot;Keys&quot;}]</string></map>' > /tmp/foot.xml
adb push /tmp/foot.xml /data/local/tmp/foot.xml; U=$(adb shell stat -c %U /data/data/$P); adb shell "mkdir -p /data/data/$P/shared_prefs; cp /data/local/tmp/foot.xml /data/data/$P/shared_prefs/foot.xml; chown -R $U:$U /data/data/$P/shared_prefs; restorecon -R /data/data/$P"
adb logcat -c; adb shell am start -n $P/com.brainjar.fx.MainActivity >/dev/null; sleep 10; A=$(adb shell pidof $P)
for i in $(seq 1 48); do sleep 10; B=$(adb shell pidof $P); if [ "$A" != "$B" ]; then echo "BT app gone after $((i*10+10)) s ($A -> $B)"; break; fi; done; echo "BT end: before=$A now=$(adb shell pidof $P)"
adb logcat -d | grep -E "FATAL EXCEPTION" -A14 | head -30 | cut -c1-220 | sed 's/^/BT /'; adb logcat -d | grep -iE "too many MIDI|openBluetooth|midi bluetooth|startScan" | tail -4 | cut -c1-200 | sed 's/^/BT log /'; echo "BT tries: $(adb logcat -d | grep -ciE 'BluetoothMidiDevice|BluetoothMidiService')"
echo "BT opens: $(adb logcat -d | grep -c "openBluetoothDevice()") scans: $(adb logcat -d | grep -icE "startScan|onScannerRegistered")"
