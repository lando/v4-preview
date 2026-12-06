<?php
/**
 * Plugin Name: Example
 * Version: 0.1.0
 */
require_once __DIR__ . "/vendor/autoload.php";

add_action("wp_footer", function () {
  echo \ExamplePlugin\Marker::comment();
});
