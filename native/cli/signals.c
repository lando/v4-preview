#include <signal.h>
#include <stdint.h>
#include <unistd.h>

static volatile sig_atomic_t lando_sig;

static void lando_on_sig(int sig) { lando_sig = sig; }

uint32_t lando_install_signals(void) {
    signal(SIGINT, lando_on_sig);
    signal(SIGTERM, lando_on_sig);
    signal(SIGHUP, lando_on_sig);
    return 1;
}

uint32_t lando_take_signal(void) {
    uint32_t sig = (uint32_t)lando_sig;
    lando_sig = 0;
    return sig;
}

void lando_wait_signal(void) { pause(); }
