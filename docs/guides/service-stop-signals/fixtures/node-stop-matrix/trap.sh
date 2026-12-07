name=${STOP_NAME:-shell}
trap 'sleep 1.5; echo "stopped SIGTERM 0" >"/app/stopped-$name.txt"; exit 0' TERM
# Ready only once the trap exists, so a stop can never arrive before it.
: >"/app/ready-$name.txt"
while :; do sleep 0.2; done
