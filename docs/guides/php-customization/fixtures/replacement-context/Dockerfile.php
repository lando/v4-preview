FROM php:8.3-fpm-trixie
RUN docker-php-ext-install pdo_mysql
