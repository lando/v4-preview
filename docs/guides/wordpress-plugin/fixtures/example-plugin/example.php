<?php
/**
 * Plugin Name: Example
 * Version: 0.1.0
 */
add_action("wp_footer", function () {
  echo "<!-- example-plugin-active -->";
});
