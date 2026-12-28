#!/bin/bash
set -u

# Battery text for the bar: time left on battery, percentage on the charger.
# UPower's DisplayDevice combines the batteries that are present, weighted by
# capacity, so a removed battery or one of another size needs no special case.
#
# busctl prints one "<type> <value>" line per property, such as "d 22.145901".
# IsPresent comes last: when it was read, so were the others.
{
    read -r _ state
    read -r _ percentage
    read -r _ seconds
    read -r _ present
} < <(
    busctl --system get-property org.freedesktop.UPower \
        /org/freedesktop/UPower/devices/DisplayDevice org.freedesktop.UPower.Device \
        State Percentage TimeToEmpty IsPresent 2>/dev/null
)

percentage=${percentage%.*}

# UPDeviceState: 1 = charging, 2 = discharging
if [ "$present" != "true" ]; then
    # No battery, or no answer from UPower
    echo "BAT: --"
elif [ "$state" = 2 ] && [ "$seconds" -gt 0 ]; then
    printf 'BAT: %d:%02d\n' "$((seconds / 3600))" "$((seconds / 60 % 60))"
elif [ "$state" = 1 ] || [ "$state" = 2 ] || [ "$percentage" -lt 95 ]; then
    # Charging, held at the charge limit, or no time estimate yet
    echo "BAT: ${percentage}%"
else
    echo "BAT: FULL"
fi
