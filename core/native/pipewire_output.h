#ifndef MTAI_PIPEWIRE_OUTPUT_H
#define MTAI_PIPEWIRE_OUTPUT_H
#include "pcm_custody.h"
#include "output_position.h"
#include <pipewire/pipewire.h>
#include <spa/param/audio/raw.h>
#include <array>
#include <atomic>
#include <memory>
#include <mutex>

namespace mtai::avatar {
// One serialized nonRT control worker owns these synchronous operations. It is
// NOT libuv's receive thread, the PW mainloop or the RT processing loop. The
// worker and this owner remain alive until close joins. Notify only schedules
// later collection (e.g. uv_async); never enters JS or reenters control APIs.
class PipewireOutput {
 public:
  PipewireOutput(Target target,Layout layout,PcmCustody::Notify notify,void* data);
  ~PipewireOutput();
  PipewireOutput(const PipewireOutput&)=delete;
  PipewireOutput& operator=(const PipewireOutput&)=delete;
  void open(); // actual format/buffers/usable state acceptance
  void submit(AudioRange audio);
  void submit(ResolvedFrame frame); // already B-eligible, never reschedules
  std::vector<PcmCompletion> collect();
  std::optional<OutputPosition> take_position();
  void stop(const Target& target,const std::string& turn);
  void begin_end(); // nonblocking whole-attachment admission fence
  bool advance_drain(); // notification-driven: true only after actual drained
  void end_and_drain(); // synchronous caller convenience, never worker command
  void request_cancel(); // cross-thread permanent fence + actual wait wake
  void close(); // actual custody+stream+thread-loop join; repeatable
 private:
  struct BufferInfo {bool usable;};
  struct Invocation {PcmCustody::Command command;void* data;};
  void barrier(PcmCustody::Command,void*);
  void check();
  void signal() noexcept;
  void failure(int error) noexcept;
  void wait_paused();
  void process() noexcept;
  void accept_buffer(pw_buffer*);
  void reserve_spans(uint64_t end);
  void observe_position(const pw_time& timing, uint64_t now, bool usable) noexcept;
  std::vector<OutputSpan> spans_; // storage allocated off the data loop
  size_t first_span_ = 0, span_count_ = 0;
  uint64_t handed_samples_ = 0;
  OutputPosition position_{};
  bool position_changed_ = false;
  std::atomic<bool> streaming_{false};
  static int invoked(spa_loop*,bool,uint32_t,const void*,size_t,void*) noexcept;
  static void completed(void*) noexcept;
  static void event(void*,uint64_t) noexcept;
  static void state(void*,pw_stream_state,pw_stream_state,const char*) noexcept;
  static void format(void*,uint32_t,const spa_pod*) noexcept;
  static void added(void*,pw_buffer*) noexcept;
  static void removed(void*,pw_buffer*) noexcept;
  static void processing(void*) noexcept;
  static void drained(void*) noexcept;
  static pw_stream_events callbacks();
  Target target_;Layout layout_;uint32_t output_channels_=0;uint32_t upsample_factor_=1;uint32_t output_rate_=0;
  std::array<int16_t, SPA_AUDIO_MAX_CHANNELS> prev_samples_{};bool has_prev_sample_=false;
  PcmCustody::Notify notify_;void* notify_data_;
  pw_thread_loop* loop_=nullptr;pw_stream* stream_=nullptr;spa_source* completion_event_=nullptr;
  std::unique_ptr<PcmCustody> custody_;
  pw_stream_events callbacks_{};
  pw_stream_state state_=PW_STREAM_STATE_UNCONNECTED;
  size_t usable_buffers_=0;
  bool started_=false,connected_=false,format_ready_=false,opened_=false,ended_=false,drain_started_=false,drained_=false,closed_=false;
  uint64_t drain_observed_ns_ = 0; // PipeWire mainloop, protected by its lock
  bool timeline_audio_submitted_ = false;
  std::atomic<bool> drain_on_pull_{false};
  std::atomic<bool> pull_drain_started_{false}; // flush requested by the processing loop
  std::atomic<int> error_{0};
  std::atomic<bool> cancelled_{false};
  std::mutex loop_lifetime_; // publication/destruction vs external cancel wake
};
}  // namespace mtai::avatar
#endif
