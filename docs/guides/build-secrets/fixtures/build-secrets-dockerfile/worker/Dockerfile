FROM alpine:3.22
RUN --mount=type=secret,id=ASSETS_TOKEN \
    wget -q --header "Authorization: Bearer $(cat /run/secrets/ASSETS_TOKEN)" \
    -O /opt/fonts.tgz https://assets.example.com/fonts.tgz
