package.path = './?.lua;./server/script/tools/?.lua'

local json = require 'json'
local scopes = require 'package.semanticTokenScope'
io.write(json.encode(scopes))
