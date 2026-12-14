#ifndef MTAI_OUTPUT_POSITION_H
#define MTAI_OUTPUT_POSITION_H

#include <pipewire/stream.h>
#include <algorithm>
#include <cstdint>
#include <limits>
#include <optional>

namespace mtai::avatar {
// The PipeWire estimate for the first sample of one successfully queued range.
// An empty processing cycle never creates a range. A silent PCM sample does.
struct OutputSpan {
  uint64_t sample_start, sample_count, presentation_ns;
  uint32_t sample_rate;

  uint64_t played_at(uint64_t monotonic_ns) const noexcept {
    if (monotonic_ns <= presentation_ns) return sample_start;
    const auto elapsed = static_cast<__uint128_t>(monotonic_ns - presentation_ns) * sample_rate;
    const auto played = std::min<__uint128_t>(sample_count, elapsed / 1000000000);
    return sample_start + static_cast<uint64_t>(played);
  }
};

// pw_time.now and delay describe the same graph cycle. queued and buffered
// use stream frames (stream_rate when upsampling, otherwise sample_rate), while
// delay uses the graph's fractional tick period. OutputSpan stays in sample_rate.
inline std::optional<OutputSpan> output_span(const pw_time& time, uint32_t sample_rate,
    uint64_t sample_start, uint64_t sample_count, uint32_t stream_rate = 0) noexcept {
  const uint32_t queue_rate = stream_rate ? stream_rate : sample_rate;
  if (time.now <= 0 || time.delay < 0 || !sample_rate || !queue_rate || !time.rate.num || !time.rate.denom || !sample_count ||
      sample_count > std::numeric_limits<uint64_t>::max() - sample_start) return {};
  constexpr uint64_t second = 1000000000;
  const auto frames = static_cast<__uint128_t>(time.queued) + time.buffered;
  const auto ticks = static_cast<__uint128_t>(time.delay) * time.rate.num;
  const auto ns = time.now + (ticks * second + time.rate.denom - 1) / time.rate.denom +
      (frames * second + queue_rate - 1) / queue_rate;
  if (ns > std::numeric_limits<uint64_t>::max()) return {};
  return OutputSpan{sample_start, sample_count, static_cast<uint64_t>(ns), sample_rate};
}
}  // namespace mtai::avatar
#endif
