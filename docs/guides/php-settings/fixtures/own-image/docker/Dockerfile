FROM docker.io/library/php:8.4-cli-alpine
ENV PHP_INI_SCAN_DIR=:/etc/acme/php
RUN mkdir -p /etc/acme/php && printf 'memory_limit = 111M\ndefault_socket_timeout = 11\nuser_agent = from-image\n' > /etc/acme/php/acme.ini
