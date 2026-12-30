#ifndef LANDO_CRYPTO_LOCK_H
#define LANDO_CRYPTO_LOCK_H
#define enter lando_fetch_crypto_enter
#define leave lando_fetch_crypto_leave
void enter(void);
void leave(void);
#endif
