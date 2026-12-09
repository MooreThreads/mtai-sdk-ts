#ifndef MTAI_NODE_MEDIA_VERSION_H
#define MTAI_NODE_MEDIA_VERSION_H
#include "local_media_protocol.h"
#include <node_api.h>

namespace mtai::avatar {
inline uint16_t media_version(napi_env env, napi_value value) {
  double number;
  if (napi_get_value_double(env, value, &number) != napi_ok || (number != 2 && number != 3))
    throw ProtocolError("unsupported local media version");
  return static_cast<uint16_t>(number);
}
}
#endif
