#!/bin/sh
# A private slow network for testing (needs sudo). Nothing else on the machine is slowed down:
# the client runs in its own network namespace, joined to this machine by a delayed virtual cable.
#   lab.sh up [delay-ms-each-way] [loss-%] [rate]   lab.sh set ...   lab.sh down
#   lab.sh cut / heal      drop all traffic / restore     lab.sh noudp / udp    block or allow UDP
#   lab.sh roam            change the client's IP address
set -e
NS=wslab; A=10.77.0.1; B=10.77.0.2; C=10.77.0.3
shape() {
  sudo tc qdisc replace dev wslab0 root netem limit 20000 delay "${1:-250}ms" loss "${2:-0}%" ${3:+rate $3}
  sudo ip netns exec $NS tc qdisc replace dev wslab1 root netem limit 20000 delay "${1:-250}ms" loss "${2:-0}%" ${3:+rate $3}
}
in_ns() { sudo ip netns exec $NS "$@"; }
case "$1" in
  up)
    "$0" down 2>/dev/null || true
    sudo ip netns add $NS
    sudo ip link add wslab0 type veth peer name wslab1 netns $NS
    sudo ip addr add $A/24 dev wslab0; sudo ip link set wslab0 up
    in_ns ip addr add $B/24 dev wslab1; in_ns ip link set wslab1 up; in_ns ip link set lo up
    shift; shape "$@" ;;
  set) shift; shape "$@" ;;
  cut) in_ns iptables -I OUTPUT -o wslab1 -j DROP; in_ns iptables -I INPUT -i wslab1 -j DROP ;;
  heal) in_ns iptables -F ;;
  noudp) in_ns iptables -I OUTPUT -p udp -j DROP ;;
  udp) in_ns iptables -F ;;
  roam) in_ns ip addr del $B/24 dev wslab1; in_ns ip addr add $C/24 dev wslab1 ;;
  home) in_ns ip addr del $C/24 dev wslab1; in_ns ip addr add $B/24 dev wslab1 ;;
  down) sudo ip netns del $NS 2>/dev/null || true; sudo ip link del wslab0 2>/dev/null || true ;;
  *) sed -n 2,8p "$0"; exit 1 ;;
esac
