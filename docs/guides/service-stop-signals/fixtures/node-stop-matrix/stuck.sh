# A wrapper with a real TERM handler that waits on a foreground child which is a
# different executable with its own handler. The wrapper cannot forward, so the
# child must be rescued shortly before the deadline.
trap 'echo stopping' TERM
node /app/server.mjs
