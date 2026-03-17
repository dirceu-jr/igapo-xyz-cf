#!/bin/bash
set -e

echo "Starting installation..."

# Install rtl-sdr dependencies
echo "Updating packages and installing rtl-sdr dependencies..."
sudo apt-get update
sudo apt-get install -y librtlsdr-dev libncurses-dev

# Download and compile dump1090
INSTALL_DIR="$HOME/igapo-xyz"
mkdir -p "$INSTALL_DIR"
cd "$INSTALL_DIR"

if [ ! -d "dump1090" ]; then
    echo "Downloading dump1090 repository zip..."
    wget -O dump1090-master.zip https://github.com/flightaware/dump1090/archive/refs/heads/master.zip
    unzip -q dump1090-master.zip
    mv dump1090-master dump1090
    rm dump1090-master.zip
else
    echo "dump1090 directory already exists, skipping download..."
fi

echo "Compiling dump1090..."
cd dump1090
make
cd ..

# Configure dump1090 to run on boot with systemd
echo "Creating systemd service for dump1090..."
cat << EOF | sudo tee /etc/systemd/system/dump1090.service
[Unit]
Description=dump1090 ADS-B Decoder
After=network.target

[Service]
ExecStart=$INSTALL_DIR/dump1090/dump1090 --net --raw --adaptive-range --adaptive-burst
WorkingDirectory=$INSTALL_DIR/dump1090
Restart=always
RestartSec=5
User=$USER

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable dump1090.service
sudo systemctl restart dump1090.service

# Download and extract the bundled zip file
echo "Downloading the application bundle..."

# URL for the zip bundle. Replace this with the actual URL.
BUNDLE_URL="https://igapo.xyz/bundle.zip"
ZIP_FILE="bundle.zip"

wget -O "$ZIP_FILE" "$BUNDLE_URL" || { echo "Error: Could not download $BUNDLE_URL"; exit 1; }

echo "Extracting the bundle..."
unzip -o "$ZIP_FILE"

# Make sure the extracted files exist
if [ ! -f "adsb_reader.py" ] || [ ! -f "requirements.txt" ]; then
    echo "Error: The extracted zip did not contain adsb_reader.py or requirements.txt"
    exit 1
fi

rm "$ZIP_FILE"

# Set up virtual environment and install dependencies
echo "Setting up Python virtual environment and installing dependencies..."
python3 -m venv venv
source venv/bin/activate
if [ -f "requirements.txt" ]; then
    pip install -r requirements.txt
else
    pip install requests python-dotenv
fi

# Configure Python script run on boot with systemd
echo "Creating systemd service for the Python script..."
cat << EOF | sudo tee /etc/systemd/system/adsb_reader.service
[Unit]
Description=ADSB Reader Python Script
After=network.target dump1090.service

[Service]
ExecStart=$INSTALL_DIR/venv/bin/python $INSTALL_DIR/adsb_reader.py
WorkingDirectory=$INSTALL_DIR
Restart=always
RestartSec=10
User=$USER
Environment="PATH=$INSTALL_DIR/venv/bin"

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable adsb_reader.service
sudo systemctl restart adsb_reader.service

echo "========================================="
echo "Installation complete!"
echo "dump1090 and adsb_reader are configured to start on boot."
echo "You can check their status with:"
echo "sudo systemctl status dump1090.service"
echo "sudo systemctl status adsb_reader.service"
echo "========================================="
