require "webrick"

server = WEBrick::HTTPServer.new(BindAddress: "0.0.0.0", Port: 4567)
server.mount_proc("/") { |_request, response| response.body = "Hello from web\n" }
trap("TERM") { server.shutdown }
server.start
