<?php
namespace Adminer;

// adminer override ok
if (!class_exists(Plugin::class, false)) {
    return;
}

return new class extends Plugin {};
