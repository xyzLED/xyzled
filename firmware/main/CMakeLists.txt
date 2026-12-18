idf_component_register(
    SRCS "main.c" "config.c" "leds.c" "ledtypes.c" "effects.c" "ledmap.c" "render.c" "mapping.c" "ble_map.c" "net.c" "web.c"
    INCLUDE_DIRS "."
    EMBED_TXTFILES "www/index.html"
    PRIV_REQUIRES nvs_flash esp_wifi esp_netif esp_event esp_http_server esp_partition esp_timer app_update
                  esp_driver_gpio esp_driver_rmt esp_hal_gpio bt lwip esp_app_format esp_rom)

# Default address of the mapper app shown on the Map page: https://xyzled.github.io/xyzled/mapper/
# (see config.c). A fork's build writes its own GitHub Pages address into mapper_url.txt.
if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/mapper_url.txt")
    file(STRINGS "${CMAKE_CURRENT_SOURCE_DIR}/mapper_url.txt" MAPPER_URL LIMIT_COUNT 1)
    target_compile_definitions(${COMPONENT_LIB} PRIVATE DEFAULT_MAPPER_URL="${MAPPER_URL}")
endif()
