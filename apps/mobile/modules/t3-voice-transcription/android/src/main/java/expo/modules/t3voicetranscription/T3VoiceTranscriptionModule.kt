package expo.modules.t3voicetranscription

import android.content.res.Resources
import android.os.Build
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.modules.ModuleDefinitionBuilder
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class T3VoiceTranscriptionModule : Module() {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val lock = Any()
  private var operation: Pair<Int, Job>? = null
  private val recorders = ConcurrentHashMap<String, LiveVoiceRecorder>()

  override fun definition() = ModuleDefinition {
    Name("T3VoiceTranscription")

    defineDecodeRecording()

    AsyncFunction("checkAvailability").Coroutine<Boolean> {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
        false
      } else {
        withContext(Dispatchers.IO) {
          val context = requireNotNull(appContext.reactContext)
          val locale = speechLocale(Resources.getSystem().configuration.locales[0])
          isGoogleVoiceTranscriptionSupported { MlKitSpeechClient(context, locale, it) }
        }
      }
    }

    AsyncFunction("prepare") { id: Int, promise: Promise ->
      runOperation(id, promise, "preparation-failed") {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
          throw VoiceTranscriptionException(
            "unavailable",
            "Voice transcription requires Android 12 or later."
          )
        }
        val context = requireNotNull(appContext.reactContext)
        val locale = speechLocale(Resources.getSystem().configuration.locales[0])
        val mode = prepareGoogleVoiceTranscription { MlKitSpeechClient(context, locale, it) }
        mapOf("locale" to locale.toLanguageTag(), "mode" to mode)
      }
    }

    AsyncFunction("transcribe") {
        id: Int,
        uri: String,
        language: String,
        mode: Int,
        promise: Promise
      ->
      runOperation(id, promise, "transcription-failed") {
        val context = requireNotNull(appContext.reactContext)
        MlKitSpeechClient(context, Locale.forLanguageTag(language), mode).use { it.transcribe(uri) }
      }
    }

    AsyncFunction("startLive") {
        id: Int,
        uri: String,
        language: String,
        mode: Int,
        promise: Promise
      ->
      runOperation(id, promise, "transcription-failed") {
        val recorder = recorders.values.firstOrNull { it.uri == uri }
          ?: error("The voice recording is no longer available.")
        val context = requireNotNull(appContext.reactContext)
        MlKitSpeechClient(context, Locale.forLanguageTag(language), mode).use {
          recorder.transcribe(uri, it)
        }
      }
    }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      defineLiveRecorder()
    }

    AsyncFunction("cancel") { id: Int, promise: Promise ->
      scope.launch {
        val job = synchronized(lock) { operation?.takeIf { it.first == id }?.second }
        job?.cancelAndJoin()
        promise.resolve(null)
      }
    }

    OnDestroy {
      recorders.values.toList().forEach { it.sharedObjectDidRelease() }
      scope.cancel()
    }
  }

  private fun ModuleDefinitionBuilder.defineDecodeRecording() {
    AsyncFunction("decodeRecording").Coroutine { uri: String ->
      val context = requireNotNull(appContext.reactContext)
      withContext(Dispatchers.IO) {
        require(android.net.Uri.parse(uri).scheme == "file") { "Expected a local recording." }
        withRecordedPcm(context, uri) { pcm -> pcm.readBytes() }
      }
    }

    AsyncFunction("encodeRecordingToWavFile") {
        sourceUri: String,
        destinationUri: String,
        maxBytes: Int,
        promise: Promise
      ->
      val context = appContext.reactContext
      if (context == null) {
        promise.reject("transcription-failed", "React context is unavailable.", null)
        return@AsyncFunction
      }
      scope.launch(Dispatchers.IO) {
        val outcome = runCatching {
          val parsedSource = android.net.Uri.parse(sourceUri)
          val parsedDestination = android.net.Uri.parse(destinationUri)
          require(parsedSource.scheme == "file" && parsedDestination.scheme == "file") {
            "Expected local file URIs."
          }
          val destinationPath = requireNotNull(parsedDestination.path) {
            "Expected a destination path."
          }
          withRecordedPcm(context, sourceUri) { pcm ->
            val pcmBytes = pcm.length()
            requireCompleteAudio(pcmBytes > 0 && pcmBytes % 2 == 0L) {
              "The recording did not contain complete audio samples."
            }
            val totalBytes = pcmBytes + 44L
            if (totalBytes > maxBytes.toLong()) {
              throw VoiceTranscriptionException(
                "audio-too-large",
                "Recording exceeds maximum upload size."
              )
            }
            val destination = File(destinationPath)
            destination.parentFile?.mkdirs()
            val temp = File(destination.parentFile, "${destination.name}.tmp")
            var copyingToDestination = false
            try {
              val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
                put("RIFF".toByteArray(Charsets.US_ASCII))
                putInt((36L + pcmBytes).toInt())
                put("WAVEfmt ".toByteArray(Charsets.US_ASCII))
                putInt(16)
                putShort(1)
                putShort(1)
                putInt(16000)
                putInt(32000)
                putShort(2)
                putShort(16)
                put("data".toByteArray(Charsets.US_ASCII))
                putInt(pcmBytes.toInt())
              }.array()
              temp.outputStream().use { out ->
                out.write(header)
                pcm.inputStream().use { input -> input.copyTo(out, 65536) }
              }
              if (!temp.renameTo(destination)) {
                copyingToDestination = true
                temp.copyTo(destination, overwrite = true)
                temp.delete()
              }
            } catch (error: Throwable) {
              temp.delete()
              if (copyingToDestination) destination.delete()
              throw error
            }
            totalBytes.toInt()
          }
        }
        outcome.fold(
          onSuccess = { promise.resolve(it) },
          onFailure = { error ->
            val code = voiceTranscriptionErrorCode(error, "transcription-failed")
            promise.reject(code, error.message, error)
          }
        )
      }
    }
  }

  private fun ModuleDefinitionBuilder.defineLiveRecorder() {
    Class(LiveVoiceRecorder::class) {
      Constructor {
        check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.S)
        LiveVoiceRecorder(requireNotNull(appContext.reactContext), appContext, scope) {
          recorders.remove(it)
        }.also { recorders[it.id] = it }
      }
      Property("uri") { recorder -> recorder.uri }
      AsyncFunction("prepareToRecordAsync") Coroutine { recorder: LiveVoiceRecorder ->
        withContext(Dispatchers.IO) { recorder.prepare(streamPcm = false, recordPcmOnly = false) }
      }
      AsyncFunction("prepareToStreamPcmAsync") Coroutine { recorder: LiveVoiceRecorder ->
        withContext(Dispatchers.IO) { recorder.prepare(streamPcm = true, recordPcmOnly = false) }
      }
      AsyncFunction("prepareToRecordPcmAsync") Coroutine { recorder: LiveVoiceRecorder ->
        withContext(Dispatchers.IO) { recorder.prepare(streamPcm = false, recordPcmOnly = true) }
      }
      Function("record") { recorder: LiveVoiceRecorder -> recorder.record() }
      AsyncFunction("stop") Coroutine { recorder: LiveVoiceRecorder -> recorder.stop() }
      Function("getStatus") { recorder: LiveVoiceRecorder -> recorder.status() }
      Function("getAvailableInputs") { recorder: LiveVoiceRecorder -> recorder.inputs() }
      AsyncFunction("setInput") Coroutine { recorder: LiveVoiceRecorder, uid: String ->
        recorder.setInput(uid)
      }
      Function("cancelInputSelection") { recorder: LiveVoiceRecorder ->
        recorder.cancelInputSelection()
      }
    }
  }

  private fun runOperation(
    id: Int,
    promise: Promise,
    errorCode: String,
    block: suspend () -> Any?
  ) {
    var result: Result<Any?>? = null
    val job = scope.launch(start = CoroutineStart.LAZY) {
      result = runCatching { block() }
    }
    synchronized(lock) {
      if (operation != null) {
        job.cancel()
        promise.reject("busy", "Another voice transcription is already active.", null)
        return
      }
      operation = id to job
    }
    job.invokeOnCompletion { cause ->
      synchronized(lock) { if (operation?.first == id) operation = null }
      val outcome = cause?.let { Result.failure<Any?>(it) } ?: result
        ?: Result.failure(CancellationException("Voice transcription was cancelled."))
      outcome.fold(
        onSuccess = { promise.resolve(it) },
        onFailure = { error ->
          val code = voiceTranscriptionErrorCode(error, errorCode)
          promise.reject(code, error.message, error)
        }
      )
    }
    job.start()
  }
}
