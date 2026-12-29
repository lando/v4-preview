#ifndef LANDO_INTERNAL_ORDINARY_H
#define LANDO_INTERNAL_ORDINARY_H

/* Baseline process admission. Callers retain their own path and file policy. */
#if defined(__linux__) && (defined(__GNUC__) || defined(__clang__))
__attribute__((visibility("hidden")))
#endif
int lando_ordinary_process(void);

#endif
