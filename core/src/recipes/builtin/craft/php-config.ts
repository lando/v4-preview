/** Craft CMS installation and web PHP need more than the image's 128 MiB default. */
export const CRAFT_PHP_INI_PATH = ".lando/php/craft.ini";
export const CRAFT_PHP_INI = "memory_limit = 512M\n";
export const CRAFT_PHP_INI_TARGET = "/usr/local/etc/php/conf.d/50-lando-craft.ini";
