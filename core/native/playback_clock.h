#ifndef MTAI_AVATAR_PLAYBACK_CLOCK_H
#define MTAI_AVATAR_PLAYBACK_CLOCK_H

#include <cstdint>
#include <limits>
#include <stdexcept>

namespace mtai::avatar {

struct PhaseDecision {
  uint64_t deadline_ns;
  uint64_t old_deadline_ns;
  uint64_t initial_origin_ns;
  uint64_t origin_ns;
  uint64_t revision;
  uint64_t effective_sequence;
  bool reanchored;
};

// The first frame anchors the attachment's 25 fps timeline. A late frame is
// already due on receipt; subsequent frames keep their original deadlines.
class PlaybackClock {
 public:
  static constexpr uint64_t period_ns = 40000000;

  PhaseDecision receive(uint64_t sequence, uint64_t received_ns) {
    if (last_sequence_ == std::numeric_limits<uint64_t>::max() ||
        sequence != last_sequence_ + 1) {
      throw std::invalid_argument("noncontiguous frame sequence");
    }
    if (sequence == 1) origin_ = received_ns;
    if (sequence - 1 > (std::numeric_limits<uint64_t>::max() - origin_) / period_ns) {
      throw std::overflow_error("phase deadline representation overflow");
    }
    const uint64_t deadline = origin_ + (sequence - 1) * period_ns;
    last_sequence_ = sequence;
    // Keep the v2 phase metadata: the original phase applies from frame one.
    return {deadline, deadline, origin_, origin_, 0, 1, false};
  }

 private:
  uint64_t origin_ = 0;
  uint64_t last_sequence_ = 0;
};

}  // namespace mtai::avatar
#endif
