FROM alpine:3.22
RUN --mount=type=secret,id=assets_token \
    wget -q --header "Authorization: Bearer $(cat /run/secrets/assets_token)" \
    -O /opt/fonts.tgz https://assets.example.com/fonts.tgz
