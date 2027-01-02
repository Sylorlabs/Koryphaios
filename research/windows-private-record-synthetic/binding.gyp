{
  "targets": [
    {
      "target_name": "kory_private_record_probe",
      "sources": ["probe.cc"],
      "libraries": ["Crypt32.lib", "Advapi32.lib", "Ole32.lib"],
      "defines": ["NAPI_VERSION=8", "WIN32_LEAN_AND_MEAN", "NOMINMAX"],
      "msvs_settings": {
        "VCCLCompilerTool": {
          "AdditionalOptions": ["/std:c++17"],
          "ExceptionHandling": 1
        }
      }
    }
  ]
}
