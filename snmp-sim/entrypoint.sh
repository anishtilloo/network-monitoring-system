#!/bin/sh
# Configures snmpd from env vars, then generates some background traffic / CPU load
# so the dashboard has something to draw.
set -e
rnd() { od -An -N2 -tu2 /dev/urandom | tr -d " "; }
: "${SYS_NAME:=sim-device}"
: "${SYS_LOCATION:=Lab}"
: "${SYS_CONTACT:=noc@example.com}"
: "${COMMUNITY:=public}"
: "${V3_USER:=monitor}"
: "${V3_AUTH_KEY:=monitorAuth123}"
: "${V3_PRIV_KEY:=monitorPriv123}"
: "${SYS_DESCR:=}"

mkdir -p /etc/snmp /var/lib/net-snmp
cat > /etc/snmp/snmpd.conf <<CONF
agentAddress udp:0.0.0.0:161
rocommunity ${COMMUNITY} default
createUser ${V3_USER} SHA "${V3_AUTH_KEY}" AES "${V3_PRIV_KEY}"
rouser ${V3_USER} priv
sysName ${SYS_NAME}
sysLocation ${SYS_LOCATION}
sysContact ${SYS_CONTACT}
CONF
[ -n "$SYS_DESCR" ] && echo "sysDescr ${SYS_DESCR}" >> /etc/snmp/snmpd.conf

# Traffic: ping peers on the monitored network with varying payload sizes
if [ -n "$PEERS" ]; then
  (
    while true; do
      for p in $PEERS; do
        size=$(( ($(rnd) % 60000) + 1000 ))
        ping -q -c 20 -i 0.2 -s "$size" "$p" >/dev/null 2>&1 || true
      done
      sleep $(( $(rnd) % 10 ))
    done
  ) &
fi

# CPU: short random busy bursts
(
  while true; do
    sleep $(( ($(rnd) % 90) + 30 ))
    timeout $(( ($(rnd) % 20) + 5 )) sh -c 'while :; do :; done' || true
  done
) &

exec snmpd -f -Lo -C -c /etc/snmp/snmpd.conf
