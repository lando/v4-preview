// Projection of the bundled Hugo recipe's public static frontend.
(({ args }) => args.value === "hugo"
    ? '{"name":"web","type":"static:nginx","port":80,"webroot":"public"}'
    : '{"name":"web","type":"static:caddy","port":8080,"webroot":"dist"}')
