// Independent check of RC.3's Windows Graphics Capture path on the runner's desktop.
// The only target is this process's fixture. Return two RGB samples, never an image.
#include <d3d11.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <winrt/Windows.Graphics.Imaging.h>
#include <winrt/Windows.Storage.Streams.h>

static int capture_fixture(HWND window) {
    using namespace winrt::Windows::Graphics::Capture;
    using namespace winrt::Windows::Graphics::DirectX;
    const char *stage = "Initialize";
    try {
        winrt::init_apartment(winrt::apartment_type::multi_threaded);
        stage = "IsSupported";
        if (!GraphicsCaptureSession::IsSupported()) {
            puts(R"({"stage":"IsSupported","hresult":"unsupported"})");
            return 0;
        }

        stage = "D3D11CreateDevice";
        winrt::com_ptr<ID3D11Device> device;
        winrt::check_hresult(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, device.put(), nullptr, nullptr));
        stage = "CreateDirect3D11DeviceFromDXGIDevice";
        winrt::com_ptr<IInspectable> inspectable;
        winrt::check_hresult(CreateDirect3D11DeviceFromDXGIDevice(device.as<IDXGIDevice>().get(), inspectable.put()));

        stage = "CreateForWindow";
        auto factory = winrt::get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
        GraphicsCaptureItem item{nullptr};
        winrt::check_hresult(factory->CreateForWindow(window, winrt::guid_of<GraphicsCaptureItem>(), winrt::put_abi(item)));
        stage = "CreateFramePool";
        auto graphics = inspectable.as<Direct3D11::IDirect3DDevice>();
        constexpr auto format = DirectXPixelFormat::B8G8R8A8UIntNormalized;
        auto extent = item.Size();
        auto pool = Direct3D11CaptureFramePool::CreateFreeThreaded(graphics, format, 2, extent);
        auto session = pool.CreateCaptureSession(item);
        session.IsCursorCaptureEnabled(false);
        stage = "StartCapture";
        session.StartCapture();
        stage = "ReadFrame";
        const auto deadline = GetTickCount64() + 10000;
        while (GetTickCount64() < deadline) {
            MSG message;
            while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) DispatchMessageW(&message);
            auto frame = pool.TryGetNextFrame();
            if (!frame) {
                Sleep(25);
                continue;
            }
            auto size = frame.ContentSize();
            if (size.Width < 4 || size.Height < 4 || size.Width > 4096 || size.Height > 4096) return 3;
            // The first WGC surface can predate the window's final bounds. Never
            // sample a clipped frame or the undefined pixels outside its content.
            if (size.Width > extent.Width || size.Height > extent.Height) {
                fprintf(stderr, "WGC resize %d x %d -> %d x %d\n",
                        extent.Width, extent.Height, size.Width, size.Height);
                frame.Close();
                extent = size;
                pool.Recreate(graphics, format, 2, extent);
                InvalidateRect(window, nullptr, FALSE);
                UpdateWindow(window);
                continue;
            }
            auto surface = frame.Surface();
            auto texture = surface.Description();
            auto image = winrt::Windows::Graphics::Imaging::SoftwareBitmap::CreateCopyFromSurfaceAsync(surface).get();
            int width = image.PixelWidth(), height = image.PixelHeight();
            if (width < size.Width || height < size.Height || width > 4096 || height > 4096) return 3;
            winrt::Windows::Storage::Streams::Buffer pixels(static_cast<uint32_t>(width * height * 4));
            image.CopyToBuffer(pixels);
            if (pixels.Length() != pixels.Capacity()) return 4;
            // Row stride follows the surface. Only ContentSize is valid for sampling.
            auto row = pixels.data() + 4 * width * (size.Height * 3 / 5);
            auto left = row + 4 * (size.Width / 4), right = row + 4 * (size.Width * 3 / 4);
            printf(R"({"width":%d,"height":%d,"surfaceWidth":%d,"surfaceHeight":%d,"frameWidth":%d,"frameHeight":%d,"colors":[[%d,%d,%d],[%d,%d,%d]]})",
                width, height, texture.Width, texture.Height, size.Width, size.Height,
                left[2], left[1], left[0], right[2], right[1], right[0]);
            return 0;
        }
        fputs("Timed out waiting for a Windows capture frame\n", stderr);
        return 5;
    } catch (const winrt::hresult_error &error) {
        printf(R"({"stage":"%s","hresult":"%08X"})", stage, static_cast<unsigned>(error.code().value));
        return 0;
    }
}
