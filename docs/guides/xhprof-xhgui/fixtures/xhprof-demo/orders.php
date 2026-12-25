<?php
function fetch_orders(): array
{
    usleep(100_000); // Stands in for a slow API.
    return ['A-1', 'A-2'];
}

function render_page(): void
{
    echo implode(', ', fetch_orders()) . "\n";
}

render_page();
